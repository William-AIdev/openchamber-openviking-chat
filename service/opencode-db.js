import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const DEFAULT_OPENCODE_DB_PATH = path.join(
  os.homedir(),
  '.local',
  'share',
  'opencode',
  'opencode.db',
);

export const EXPECTED_DB_SCHEMA = {
  session_v2: ['id', 'directory', 'parent_id', 'title', 'time_archived'],
  session_message: ['id', 'session_id', 'type', 'seq', 'time_created', 'data'],
  session_part: ['message_id', 'session_id', 'ordinal', 'type', 'data'],
};

export function resolveDbPath({ env = process.env, fallbackPath = DEFAULT_OPENCODE_DB_PATH } = {}) {
  const override = String(env.OPENCODE_DB_PATH || '').trim();
  return override || fallbackPath;
}

export function inspectDbSchema(dbPath = DEFAULT_OPENCODE_DB_PATH) {
  const issues = [];
  if (!existsSync(dbPath)) {
    return {
      ok: false,
      code: 'missing_db',
      dbPath,
      issues: [`OpenCode 数据库不存在：${dbPath}`],
      tables: {},
    };
  }
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000;');
    const tables = {};
    for (const [table, requiredCols] of Object.entries(EXPECTED_DB_SCHEMA)) {
      const rows = db.prepare(`PRAGMA table_info(${table})`).all();
      const cols = new Set(rows.map((r) => r.name));
      tables[table] = [...cols];
      if (cols.size === 0) {
        issues.push(`opencode.db 缺少表 ${table}`);
        continue;
      }
      const missing = requiredCols.filter((c) => !cols.has(c));
      if (missing.length > 0) {
        issues.push(`opencode.db 表 ${table} 缺少列：${missing.join(', ')}`);
      }
    }
    return {
      ok: issues.length === 0,
      code: issues.length === 0 ? 'ok' : 'db_incompatible',
      dbPath,
      issues,
      tables,
    };
  } catch (error) {
    return {
      ok: false,
      code: 'db_incompatible',
      dbPath,
      issues: [`读取 opencode.db 失败：${error instanceof Error ? error.message : String(error)}`],
      tables: {},
    };
  } finally {
    try { db?.close(); } catch {}
  }
}

function textOf(content) {
  return (Array.isArray(content) ? content : [])
    .filter((item) => item?.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text)
    .join('\n\n');
}

function errorText(error) {
  if (typeof error === 'string') return error;
  return typeof error?.message === 'string' ? error.message : '';
}

function safeParse(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function normalizeBlock(block) {
  if (!block || typeof block !== 'object') return null;
  if (block.type === 'text' && typeof block.text === 'string') {
    return { type: 'text', text: block.text };
  }
  if (block.type === 'tool') {
    return {
      type: 'tool',
      id: block.id,
      name: block.name,
      state: {
        status: block.state?.status,
        input: block.state?.input,
        error: block.state?.error,
      },
      output: textOf(block.state?.content) || errorText(block.state?.error),
    };
  }
  return null;
}

export function turnFromRow(msgRow, partRows = []) {
  if (!msgRow?.id) return null;
  const data = safeParse(msgRow.data) || {};

  if (msgRow.type === 'user') {
    let text = typeof data.text === 'string' ? data.text : '';
    if (!text.trim() && partRows.length > 0) {
      const partTexts = partRows
        .map((row) => safeParse(row.data))
        .filter((part) => part?.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text);
      text = partTexts.join('\n\n');
    }
    return text.trim() ? { role: 'user', content: text, turnId: msgRow.id } : null;
  }

  if (msgRow.type !== 'assistant') return null;

  const rawBlocks = partRows.length > 0
    ? partRows.map((row) => safeParse(row.data)).filter(Boolean)
    : (Array.isArray(data.content) ? data.content : []);

  const content = [];
  for (const block of rawBlocks) {
    const normalized = normalizeBlock(block);
    if (normalized) content.push(normalized);
  }
  if (content.length === 0) return null;

  return {
    role: 'assistant',
    content: textOf(content),
    turnId: msgRow.id,
    payload: { role: 'assistant', content },
  };
}

export function createOpenCodeDbReader({ dbPath = DEFAULT_OPENCODE_DB_PATH } = {}) {
  function withDb(fn) {
    if (!existsSync(dbPath)) {
      return { ok: false, error: `OpenCode DB not found: ${dbPath}` };
    }
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 2000;');
      return { ok: true, value: fn(db) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      try { db?.close(); } catch {}
    }
  }

  function readSessionTurns(sessionId) {
    return withDb((db) => {
      const session = db.prepare(
        'SELECT id, directory, parent_id, title, time_archived FROM session_v2 WHERE id = ?',
      ).get(sessionId);

      const messages = db.prepare(
        `SELECT id, type, seq, time_created, data
         FROM session_message
         WHERE session_id = ? AND type IN ('user', 'assistant')
         ORDER BY seq ASC`,
      ).all(sessionId);

      const parts = db.prepare(
        `SELECT message_id, ordinal, type, data
         FROM session_part
         WHERE session_id = ? AND type IN ('text', 'tool')
         ORDER BY message_id ASC, ordinal ASC`,
      ).all(sessionId);

      const partsByMessage = new Map();
      for (const part of parts) {
        let list = partsByMessage.get(part.message_id);
        if (!list) {
          list = [];
          partsByMessage.set(part.message_id, list);
        }
        list.push(part);
      }

      const turns = [];
      for (const msg of messages) {
        const turn = turnFromRow(msg, partsByMessage.get(msg.id) || []);
        if (turn) turns.push(turn);
      }
      return {
        session: session || null,
        turns,
        messageIds: messages.map((m) => m.id),
      };
    });
  }

  function readSessionMessageIds(sessionId) {
    return withDb((db) => {
      const session = db.prepare(
        'SELECT id, directory, parent_id, title, time_archived FROM session_v2 WHERE id = ?',
      ).get(sessionId);
      const rows = db.prepare(
        `SELECT id
         FROM session_message
         WHERE session_id = ? AND type IN ('user', 'assistant')
         ORDER BY seq ASC`,
      ).all(sessionId);
      return {
        session: session || null,
        messageIds: rows.map((r) => r.id),
      };
    });
  }

  return {
    dbPath,
    readSessionTurns,
    readSessionMessageIds,
    inspectSchema: () => inspectDbSchema(dbPath),
  };
}
