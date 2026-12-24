import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SERVICE_ENTRY = fileURLToPath(new URL('../service/main.js', import.meta.url));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      server.close(() => resolve(addr.port));
    });
    server.on('error', reject);
  });
}

function createTempOpencodeDb(dbPath, sessionId, directory) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY,
      directory TEXT NOT NULL,
      parent_id TEXT,
      title TEXT,
      time_archived INTEGER
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      type TEXT NOT NULL,
      seq INTEGER NOT NULL,
      time_created INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE session_part (
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      type TEXT NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (message_id, ordinal)
    );
  `);
  db.prepare('INSERT INTO session_v2 (id, directory, parent_id, title, time_archived) VALUES (?, ?, NULL, ?, NULL)')
    .run(sessionId, directory, 'Integration Chat');
  db.prepare('INSERT INTO session_message (id, session_id, type, seq, time_created, data) VALUES (?, ?, ?, ?, ?, ?)')
    .run('msg_1', sessionId, 'user', 1, 1000, JSON.stringify({ text: '记住我喜欢极简架构方案' }));
  db.prepare('INSERT INTO session_message (id, session_id, type, seq, time_created, data) VALUES (?, ?, ?, ?, ?, ?)')
    .run('msg_2', sessionId, 'assistant', 2, 2000, JSON.stringify({ content: [] }));
  db.prepare('INSERT INTO session_part (message_id, session_id, ordinal, type, data) VALUES (?, ?, ?, ?, ?)')
    .run('msg_2', sessionId, 0, 'reasoning', JSON.stringify({ type: 'reasoning', text: 'internal thought' }));
  db.prepare('INSERT INTO session_part (message_id, session_id, ordinal, type, data) VALUES (?, ?, ?, ?, ?)')
    .run('msg_2', sessionId, 1, 'text', JSON.stringify({ type: 'text', text: '好的，已经按极简架构处理。' }));
  db.close();
}

function addTurnToDb(dbPath, sessionId, msgId, seq, text) {
  const db = new DatabaseSync(dbPath);
  db.prepare('INSERT INTO session_message (id, session_id, type, seq, time_created, data) VALUES (?, ?, ?, ?, ?, ?)')
    .run(msgId, sessionId, 'user', seq, seq * 1000, JSON.stringify({ text }));
  db.close();
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => resolve(data ? JSON.parse(data) : {}));
  });
}

async function startFakeOpenViking() {
  const state = {
    batches: [],
    policyPatches: [],
    commits: [],
    sessionExists: false,
    pendingTokens: 0,
    commitCount: 0,
    policy: { pending_token_threshold: 100_000, idle_timeout_seconds: 1800 },
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && url.pathname.startsWith('/api/v1/sessions/')) {
      if (!state.sessionExists) return send(404, { status: 'error', error: 'not found' });
      return send(200, {
        status: 'ok',
        result: {
          session_id: decodeURIComponent(url.pathname.split('/').pop()),
          pending_tokens: state.pendingTokens,
          commit_count: state.commitCount,
          memories_extracted: { total: state.commitCount * 2 },
          auto_commit_policy: state.policy,
        },
      });
    }
    if (req.method === 'POST' && url.pathname.endsWith('/messages/batch')) {
      const body = await readJsonBody(req);
      state.sessionExists = true;
      state.batches.push({ path: url.pathname, messages: body.messages || [] });
      state.pendingTokens += (body.messages || []).length * 1000;
      return send(200, { status: 'ok', result: { accepted: (body.messages || []).length } });
    }
    if (req.method === 'PATCH' && url.pathname.endsWith('/config')) {
      const body = await readJsonBody(req);
      state.policy = body.auto_commit_policy;
      state.policyPatches.push({ path: url.pathname, policy: body.auto_commit_policy });
      return send(200, { status: 'ok', result: { auto_commit_policy: state.policy } });
    }
    if (req.method === 'POST' && url.pathname.endsWith('/commit')) {
      state.commits.push(url.pathname);
      state.commitCount += 1;
      state.pendingTokens = 0;
      return send(200, { status: 'ok', result: { committed: true } });
    }
    return send(404, { error: 'not-found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return { server, url: `http://127.0.0.1:${port}`, state };
}

async function startFakeHostCallback() {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const body = await readJsonBody(req);
    calls.push(body);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ result: { saved: true } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return { server, url: `http://127.0.0.1:${port}`, calls };
}

async function waitForHealth(baseUrl, token) {
  for (let i = 0; i < 40; i += 1) {
    try {
      const res = await fetch(`${baseUrl}/health`, { headers: { Authorization: `Bearer ${token}` } });
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('service did not become ready');
}

test('full service write path: self-check, DATA_DIR, enable backfill, incremental sync, commit, archive, pause, delete', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'ov-chat-int-'));
  const ov = await startFakeOpenViking();
  const hostCb = await startFakeHostCallback();
  const port = await getFreePort();
  const token = 'int-test-token';
  const sessionId = 'ses_int_1';
  const chatDir = path.join(tmp, 'chats', '2026-12-22', 'session-int');
  const dataDir = path.join(tmp, 'service-data');
  const dbPath = path.join(tmp, 'opencode.db');
  const fakeHome = path.join(tmp, 'home');
  const hookStateDir = path.join(tmp, 'hook-state');
  const ovConfDir = path.join(fakeHome, '.openviking');

  mkdirSync(path.join(tmp, 'chats', '.openviking'), { recursive: true });
  writeFileSync(
    path.join(tmp, 'chats', '.openviking', 'config.json'),
    JSON.stringify({ version: 1, capture: { enabled: false }, recall: { enabled: true } }),
  );
  mkdirSync(chatDir, { recursive: true });
  mkdirSync(ovConfDir, { recursive: true });
  writeFileSync(path.join(ovConfDir, 'ovcli.conf'), JSON.stringify({ url: ov.url }));
  createTempOpencodeDb(dbPath, sessionId, chatDir);

  const child = spawn(process.execPath, [SERVICE_ENTRY], {
    env: {
      PATH: process.env.PATH,
      HOME: fakeHome,
      TMPDIR: os.tmpdir(),
      OPENCHAMBER_SERVICE_PORT: String(port),
      OPENCHAMBER_SERVICE_TOKEN: token,
      OPENCHAMBER_SERVICE_DATA_DIR: dataDir,
      OPENCHAMBER_HOST_CALLBACK_URL: hostCb.url,
      OPENCODE_DB_PATH: dbPath,
      OPENVIKING_PLUGIN_ROOT: process.env.OPENVIKING_PLUGIN_ROOT || path.join(os.homedir(), '.config', 'opencode', 'plugins', 'openviking'),
      OPENVIKING_HOOK_STATE_DIR: hookStateDir,
      OPENVIKING_URL: ov.url,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const base = `http://127.0.0.1:${port}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const qs = `sessionId=${encodeURIComponent(sessionId)}&directory=${encodeURIComponent(chatDir)}`;

  try {
    await waitForHealth(base, token);

    const selfCheck = await (await fetch(`${base}/self-check`, { headers })).json();
    assert.equal(selfCheck.ok, true, JSON.stringify(selfCheck));

    // Unauthenticated health must fail closed
    assert.equal((await fetch(`${base}/health`)).status, 401);

    // Initial chat status is opt-in-off
    const initial = await (await fetch(`${base}/status?${qs}`, { headers })).json();
    assert.equal(initial.summary, '未开启');

    // Toggle ON -> does NOT upload immediately; sets quill-pen mark and persists in DATA_DIR
    const onRes = await fetch(`${base}/status?${qs}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'toggle-capture', value: 'on' }),
    });
    assert.equal(onRes.status, 200);
    assert.equal(ov.state.batches.length, 0);
    assert.equal(ov.state.policyPatches.length, 0);
    assert.ok(hostCb.calls.some((c) => c.method === 'marks.set' && c.input?.target?.sessionId === sessionId && c.input?.mark?.icon === 'quill-pen'));

    // Repeated /status polling must NOT spam identical marks.set calls
    const markCallsBeforePoll = hostCb.calls.filter((c) => c.method === 'marks.set').length;
    await fetch(`${base}/status?${qs}`, { headers });
    await fetch(`${base}/status?${qs}`, { headers });
    assert.equal(hostCb.calls.filter((c) => c.method === 'marks.set').length, markCallsBeforePoll);

    const stateFile = path.join(dataDir, 'openchamber-ov-chat.json');
    assert.equal(existsSync(stateFile), true);
    const persisted = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.ok(persisted.enabledSessions[sessionId]);

    // Turn finishes with new message -> syncs queued msg_1, msg_2 + new msg_3 and patches commit policy
    addTurnToDb(dbPath, sessionId, 'msg_3', 3, '我们决定采用 SQLite 只读方案');
    const evt1 = await fetch(`${base}/session-events`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        v: 1,
        requestId: 'req_1',
        event: { id: 'evt_1', type: 'turn-finished', at: Date.now(), session: { id: sessionId, parentId: null }, project: { directory: chatDir }, linked: [] },
      }),
    });
    assert.deepEqual(await evt1.json(), { ok: true });
    assert.equal(ov.state.batches.length, 1);
    assert.deepEqual(ov.state.batches[0].messages.map((m) => m.turn_id), ['msg_1', 'msg_2', 'msg_3']);
    assert.equal(ov.state.policyPatches.length, 1);

    // Manual commit
    const commitRes = await fetch(`${base}/status?${qs}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'commit-now' }),
    });
    assert.equal(commitRes.status, 200);
    assert.equal(ov.state.commits.length, 1);

    // Archive event syncs msg_4 and commits
    addTurnToDb(dbPath, sessionId, 'msg_4', 4, '归档前最后补充一条偏好说明');
    const evt2 = await fetch(`${base}/session-events`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        v: 1,
        requestId: 'req_2',
        event: { id: 'evt_2', type: 'session-archived', at: Date.now(), session: { id: sessionId, parentId: null }, project: { directory: chatDir }, linked: [] },
      }),
    });
    assert.deepEqual(await evt2.json(), { ok: true });
    assert.equal(ov.state.batches.length, 2);
    assert.deepEqual(ov.state.batches[1].messages.map((m) => m.turn_id), ['msg_4']);
    assert.equal(ov.state.commits.length, 2);

    // Pause clears mark and stops future syncs
    const offRes = await fetch(`${base}/status?${qs}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'toggle-capture', value: 'off' }),
    });
    assert.equal(offRes.status, 200);
    assert.ok(hostCb.calls.some((c) => c.method === 'marks.set' && c.input?.target?.sessionId === sessionId && c.input?.mark === null));

    addTurnToDb(dbPath, sessionId, 'msg_5', 5, '暂停期间不该上传的消息');
    await fetch(`${base}/session-events`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        v: 1,
        requestId: 'req_3',
        event: { id: 'evt_3', type: 'turn-finished', at: Date.now(), session: { id: sessionId, parentId: null }, project: { directory: chatDir }, linked: [] },
      }),
    });
    assert.equal(ov.state.batches.length, 2);

    // Re-enable does NOT upload immediately; deleting session cleans store and clears mark
    await fetch(`${base}/status?${qs}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'toggle-capture', value: 'on' }),
    });
    assert.equal(ov.state.batches.length, 2);
    const delCallsBefore = hostCb.calls.length;
    await fetch(`${base}/session-events`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        v: 1,
        requestId: 'req_4',
        event: { id: 'evt_4', type: 'session-deleted', at: Date.now(), session: { id: sessionId, parentId: null }, project: { directory: chatDir }, linked: [] },
      }),
    });
    assert.ok(hostCb.calls.slice(delCallsBefore).some((c) => c.method === 'marks.set' && c.input?.mark === null));
    const afterDelete = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.equal(afterDelete.enabledSessions[sessionId], undefined);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => ov.server.close(resolve));
    await new Promise((resolve) => hostCb.server.close(resolve));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('degrades cleanly instead of crashing when self-check finds missing OV plugin and DB schema mismatch', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'ov-chat-bad-'));
  const port = await getFreePort();
  const token = 'bad-check-token';
  const dbPath = path.join(tmp, 'broken.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE session_v2 (id TEXT PRIMARY KEY);');
  db.close();

  const child = spawn(process.execPath, [SERVICE_ENTRY], {
    env: {
      PATH: process.env.PATH,
      HOME: os.homedir(),
      TMPDIR: os.tmpdir(),
      OPENCHAMBER_SERVICE_PORT: String(port),
      OPENCHAMBER_SERVICE_TOKEN: token,
      OPENCHAMBER_SERVICE_DATA_DIR: path.join(tmp, 'data'),
      OPENVIKING_PLUGIN_ROOT: path.join(tmp, 'missing-ov-plugin'),
      OPENCODE_DB_PATH: dbPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const base = `http://127.0.0.1:${port}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  try {
    await waitForHealth(base, token);
    const selfCheck = await (await fetch(`${base}/self-check`, { headers })).json();
    assert.equal(selfCheck.ok, false);
    assert.equal(selfCheck.checks.openvikingPlugin.ok, false);
    assert.equal(selfCheck.checks.openvikingPlugin.code, 'missing_plugin');
    assert.equal(selfCheck.checks.opencodeDb.ok, false);
    assert.equal(selfCheck.checks.opencodeDb.code, 'db_incompatible');

    const status = await (await fetch(`${base}/status?sessionId=ses_x`, { headers })).json();
    assert.equal(status.summary, '依赖异常');
    assert.equal(status.rows[0].badge.tone, 'error');
    assert.equal(status.rows[1].tone, 'error');

    const action = await fetch(`${base}/status?sessionId=ses_x`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'toggle-capture', value: 'on' }),
    });
    assert.equal(action.status, 400);
    const actionBody = await action.json();
    assert.match(actionBody.message, /依赖自检未通过/);
  } finally {
    child.kill('SIGTERM');
    rmSync(tmp, { recursive: true, force: true });
  }
});
