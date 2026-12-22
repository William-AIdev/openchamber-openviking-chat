import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_STORE_PATH = path.join(
  os.homedir(),
  '.openviking',
  'state',
  'openchamber-ov-chat.json',
);

const STORE_FILENAME = 'openchamber-ov-chat.json';
const STORE_VERSION = 1;

export function resolveStorePath({ env = process.env, fallbackPath = DEFAULT_STORE_PATH } = {}) {
  const dataDir = String(env.OPENCHAMBER_SERVICE_DATA_DIR || '').trim();
  if (dataDir) {
    return path.join(dataDir, STORE_FILENAME);
  }
  return fallbackPath;
}

function emptyStore() {
  return { version: STORE_VERSION, enabledSessions: {}, pausedSessions: {}, disabledProjects: {} };
}

function normalizeStore(raw) {
  if (!raw || typeof raw !== 'object' || raw.version !== STORE_VERSION) {
    return emptyStore();
  }
  const enabledSessions = raw.enabledSessions && typeof raw.enabledSessions === 'object' && !Array.isArray(raw.enabledSessions)
    ? raw.enabledSessions
    : {};
  const pausedSessions = raw.pausedSessions && typeof raw.pausedSessions === 'object' && !Array.isArray(raw.pausedSessions)
    ? raw.pausedSessions
    : {};
  const disabledProjects = raw.disabledProjects && typeof raw.disabledProjects === 'object' && !Array.isArray(raw.disabledProjects)
    ? raw.disabledProjects
    : {};
  return { version: STORE_VERSION, enabledSessions, pausedSessions, disabledProjects };
}

export function createOptInStore({ storePath = resolveStorePath() } = {}) {
  function read() {
    try {
      return normalizeStore(JSON.parse(readFileSync(storePath, 'utf8')));
    } catch {
      return emptyStore();
    }
  }

  function write(store) {
    const dir = path.dirname(storePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${storePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, storePath);
    try { chmodSync(storePath, 0o600); } catch {}
  }

  return {
    storePath,
    get(sessionId) {
      const store = read();
      return store.enabledSessions[sessionId] || null;
    },
    isEnabled(sessionId) {
      const store = read();
      return Boolean(store.enabledSessions[sessionId]);
    },
    list() {
      const store = read();
      return Object.entries(store.enabledSessions).map(([sessionId, entry]) => ({
        sessionId,
        ...entry,
      }));
    },
    setEnabled(sessionId, entry) {
      const store = read();
      if (entry) {
        const prev = store.enabledSessions[sessionId] || {};
        store.enabledSessions[sessionId] = {
          enabledAt: prev.enabledAt || Date.now(),
          ...prev,
          ...entry,
        };
      } else {
        delete store.enabledSessions[sessionId];
      }
      write(store);
      return store.enabledSessions[sessionId] || null;
    },
    patch(sessionId, fields) {
      const store = read();
      const prev = store.enabledSessions[sessionId];
      if (!prev) return null;
      store.enabledSessions[sessionId] = { ...prev, ...fields };
      write(store);
      return store.enabledSessions[sessionId];
    },
    getPaused(sessionId) {
      if (!sessionId) return null;
      const store = read();
      return store.pausedSessions[sessionId] || null;
    },
    isPaused(sessionId) {
      if (!sessionId) return false;
      const store = read();
      return Boolean(store.pausedSessions[sessionId]);
    },
    setPaused(sessionId, entry) {
      if (!sessionId) return null;
      const store = read();
      if (entry) {
        const prev = store.pausedSessions[sessionId] || {};
        store.pausedSessions[sessionId] = {
          pausedAt: prev.pausedAt || Date.now(),
          ...prev,
          ...entry,
        };
      } else {
        delete store.pausedSessions[sessionId];
      }
      write(store);
      return store.pausedSessions[sessionId] || null;
    },
    getDisabledProject(projectKey) {
      if (!projectKey) return null;
      const store = read();
      return store.disabledProjects[projectKey] || null;
    },
    setDisabledProject(projectKey, entry) {
      if (!projectKey) return null;
      const store = read();
      if (entry) {
        const prev = store.disabledProjects[projectKey] || {};
        store.disabledProjects[projectKey] = {
          disabledAt: prev.disabledAt || Date.now(),
          ...prev,
          ...entry,
        };
      } else {
        delete store.disabledProjects[projectKey];
      }
      write(store);
      return store.disabledProjects[projectKey] || null;
    },
  };
}
