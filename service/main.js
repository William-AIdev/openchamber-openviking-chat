import http from 'node:http';

import { createController } from './controller.js';
import { createHostClient } from './host-client.js';
import { createOpenCodeDbReader, resolveDbPath } from './opencode-db.js';
import { loadOvBridgeSafe, resolvePluginRoot } from './ov-bridge.js';
import { buildSelfCheckReport } from './self-check.js';
import { createOptInStore, resolveStorePath } from './store.js';

const SESSION_EVENTS_PATH = '/session-events';
const SESSION_EVENTS_WIRE_VERSION = 1;
const GUEST_SESSION_EVENT_TYPES = new Set([
  'turn-finished',
  'turn-failed',
  'permission-asked',
  'question-asked',
  'turn-started',
  'session-created',
  'session-archived',
  'session-deleted',
]);

const port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
const token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? '';

if (!port || !token) {
  console.error('OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required');
  process.exit(1);
}

function log(event, meta = {}) {
  const line = JSON.stringify({ ts: new Date().toISOString(), event, ...meta });
  console.error(`[openviking-chat] ${line}`);
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 1_000_000) {
        reject(new Error('request body too large'));
      }
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function readSessionEventRequest(body) {
  let wire;
  try {
    wire = JSON.parse(body);
  } catch {
    return null;
  }
  if (!wire || typeof wire !== 'object') return null;
  if (wire.v !== SESSION_EVENTS_WIRE_VERSION) return null;
  if (typeof wire.requestId !== 'string' || !wire.requestId) return null;
  const event = wire.event;
  if (!event || typeof event !== 'object') return null;
  if (typeof event.id !== 'string' || !event.id) return null;
  if (!GUEST_SESSION_EVENT_TYPES.has(event.type)) return null;
  if (!Number.isFinite(event.at)) return null;
  if (!event.session || typeof event.session.id !== 'string' || !event.session.id) return null;
  if (event.session.parentId !== null && typeof event.session.parentId !== 'string') return null;
  if (!event.project || (event.project.directory !== null && typeof event.project.directory !== 'string')) return null;
  if (!Array.isArray(event.linked)) return null;
  return wire;
}

const pluginRoot = resolvePluginRoot();
const dbPath = resolveDbPath();
const storePath = resolveStorePath();

const ovResult = await loadOvBridgeSafe({ pluginRoot });
const db = createOpenCodeDbReader({ dbPath });
const dbCheck = db.inspectSchema();
const selfCheck = buildSelfCheckReport({ ovCheck: ovResult, dbCheck });

if (!selfCheck.ok) {
  log('self_check_failed', { issues: selfCheck.issues });
} else {
  log('self_check_ok', { pluginRoot, dbPath, storePath });
}

const store = createOptInStore({ storePath });
const host = createHostClient();
const controller = createController({
  bridge: ovResult.bridge,
  db,
  store,
  host,
  selfCheck,
  log,
});

const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== `Bearer ${token}`) {
    json(res, 401, { error: 'unauthorized' });
    return;
  }

  const url = new URL(req.url ?? '/', 'http://127.0.0.1');

  try {
    if (url.pathname === '/health' && req.method === 'GET') {
      json(res, 200, { ok: true });
      return;
    }

    if (url.pathname === '/self-check' && req.method === 'GET') {
      json(res, 200, selfCheck);
      return;
    }

    if (url.pathname === '/status' && req.method === 'GET') {
      const sessionId = url.searchParams.get('sessionId') || '';
      const directory = url.searchParams.get('directory') || '';
      const view = await controller.getStatus({ sessionId, directory });
      json(res, 200, view);
      return;
    }

    if (url.pathname === '/status' && req.method === 'POST') {
      const sessionId = url.searchParams.get('sessionId') || '';
      const directory = url.searchParams.get('directory') || '';
      const body = JSON.parse((await readBody(req)) || '{}');
      const result = await controller.handleAction({
        sessionId,
        directory,
        id: String(body?.id || ''),
        value: body?.value === undefined ? undefined : String(body.value),
      });
      if (result.ok) {
        json(res, 200, { ok: true });
      } else {
        json(res, 400, { message: result.message || '操作失败' });
      }
      return;
    }

    if (url.pathname === SESSION_EVENTS_PATH && req.method === 'POST') {
      const request = readSessionEventRequest(await readBody(req));
      if (!request) {
        json(res, 400, { ok: false, error: 'invalid session event payload' });
        return;
      }
      const result = await controller.handleSessionEvent(request);
      json(res, 200, result);
      return;
    }

    json(res, 404, { error: 'not-found' });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log('request_error', { path: url.pathname, method: req.method, error: message });
    json(res, 500, { ok: false, message, error: message });
  }
});

server.listen(port, '127.0.0.1', () => {
  log('started', { port, hostCallback: host.available, selfCheckOk: selfCheck.ok });
  controller.restoreMarks().catch((error) => {
    log('restore_marks_error', { error: error?.message || String(error) });
  });
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
