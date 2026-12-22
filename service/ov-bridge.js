import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_PLUGIN_ROOT = path.join(
  os.homedir(),
  '.config',
  'opencode',
  'plugins',
  'openviking',
);

export const EXPECTED_OV_EXPORTS = {
  'lib/config.mjs': ['loadConfig'],
  'lib/shared/capture-utils.mjs': ['buildCaptureMessage', 'isCaptureEnabled'],
  'lib/shared/agent-hook-runtime.mjs': [
    'makeAgentFetchJSON',
    'addAgentMessages',
    'commitAgentSession',
    'readHookState',
    'writeHookState',
    'withAgentHookLock',
  ],
  'lib/shared/flow/commit.mjs': ['sessionCommitPolicy'],
};

const HOST_ID = 'opencode';
const SESSION_PREFIX = 'oc-';
const COMMIT_BODY = { keep_recent_count: 0 };

function toFileUrl(pluginRoot, relPath) {
  return pathToFileURL(path.join(pluginRoot, relPath)).href;
}

export function resolvePluginRoot({ env = process.env, fallbackRoot = DEFAULT_PLUGIN_ROOT } = {}) {
  const override = String(env.OPENVIKING_PLUGIN_ROOT || '').trim();
  return override || fallbackRoot;
}

export function ovSessionId(sessionId) {
  return `${SESSION_PREFIX}${sessionId}`;
}

export async function inspectOvPlugin(pluginRoot = DEFAULT_PLUGIN_ROOT) {
  const issues = [];
  const modules = {};

  if (!existsSync(pluginRoot)) {
    return {
      ok: false,
      pluginRoot,
      issues: [`OpenViking 插件目录不存在：${pluginRoot}`],
      modules,
    };
  }

  for (const [relPath, requiredExports] of Object.entries(EXPECTED_OV_EXPORTS)) {
    const fullPath = path.join(pluginRoot, relPath);
    if (!existsSync(fullPath)) {
      issues.push(`OpenViking 插件缺少文件：${relPath}`);
      continue;
    }
    try {
      const mod = await import(toFileUrl(pluginRoot, relPath));
      modules[relPath] = mod;
      const missing = requiredExports.filter((name) => typeof mod[name] !== 'function');
      if (missing.length > 0) {
        issues.push(`OpenViking ${relPath} 缺少导出函数：${missing.join(', ')}`);
      }
    } catch (error) {
      issues.push(`加载 OpenViking ${relPath} 失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { ok: issues.length === 0, pluginRoot, issues, modules };
}

function buildBridgeFromModules(pluginRoot, env, modules) {
  const { loadConfig } = modules['lib/config.mjs'];
  const { buildCaptureMessage, isCaptureEnabled } = modules['lib/shared/capture-utils.mjs'];
  const {
    makeAgentFetchJSON,
    addAgentMessages,
    commitAgentSession,
    readHookState,
    writeHookState,
    withAgentHookLock,
  } = modules['lib/shared/agent-hook-runtime.mjs'];
  const { sessionCommitPolicy } = modules['lib/shared/flow/commit.mjs'];

  function loadSessionConfig(directory) {
    return loadConfig(pluginRoot, directory || undefined, { env });
  }

  function makeClient(cfg, directory) {
    const agent = makeAgentFetchJSON(cfg, directory || '', {
      requireJsonBody: true,
    });
    return {
      fetchJSON: agent.fetchJSON,
      peerId: agent.effectivePeer?.peerId || '',
    };
  }

  async function fetchSessionStats(cfg, directory, sessionId) {
    const { fetchJSON } = makeClient(cfg, directory);
    const sid = encodeURIComponent(ovSessionId(sessionId));
    const res = await fetchJSON(`/api/v1/sessions/${sid}`, { method: 'GET' }, { timeoutMs: 4000 });
    if (res?.ok && res.result?.result) {
      return { ok: true, exists: true, stats: res.result.result };
    }
    if (res?.ok && res.result) {
      return { ok: true, exists: true, stats: res.result };
    }
    if (res?.status === 404) {
      return { ok: true, exists: false, stats: null };
    }
    return {
      ok: false,
      exists: false,
      stats: null,
      status: res?.status || 0,
      error: res?.error?.message || `HTTP ${res?.status || 0}`,
    };
  }

  async function ensureCommitPolicy(cfg, directory, sessionId, state) {
    const policy = sessionCommitPolicy(cfg);
    const key = JSON.stringify(policy);
    if (state.commitPolicy === key) return { ok: true, updated: false, policyKey: key };
    const { fetchJSON } = makeClient(cfg, directory);
    const sid = encodeURIComponent(ovSessionId(sessionId));
    const res = await fetchJSON(`/api/v1/sessions/${sid}/config`, {
      method: 'PATCH',
      body: JSON.stringify({ auto_commit_policy: policy }),
    }, { timeoutMs: 8000 });
    if (!res?.ok) {
      return {
        ok: false,
        updated: false,
        policyKey: state.commitPolicy,
        error: res?.error?.message || `HTTP ${res?.status || 0}`,
      };
    }
    return { ok: true, updated: true, policyKey: key };
  }

  return {
    available: true,
    hostId: HOST_ID,
    pluginRoot,
    ovSessionId,
    loadSessionConfig,
    isCaptureEnabled,
    buildCaptureMessage,
    makeClient,
    addAgentMessages,
    commitAgentSession,
    readHookState,
    writeHookState,
    withAgentHookLock,
    sessionCommitPolicy,
    fetchSessionStats,
    ensureCommitPolicy,
    commitBody: COMMIT_BODY,
  };
}

export async function createOvBridge({ pluginRoot = DEFAULT_PLUGIN_ROOT, env = process.env } = {}) {
  const inspection = await inspectOvPlugin(pluginRoot);
  if (!inspection.ok) {
    throw new Error(inspection.issues.join('; '));
  }
  return buildBridgeFromModules(pluginRoot, env, inspection.modules);
}

export async function loadOvBridgeSafe({ pluginRoot = DEFAULT_PLUGIN_ROOT, env = process.env } = {}) {
  const inspection = await inspectOvPlugin(pluginRoot);
  if (!inspection.ok) {
    return {
      ok: false,
      bridge: null,
      issues: inspection.issues,
      pluginRoot: inspection.pluginRoot,
    };
  }
  return {
    ok: true,
    bridge: buildBridgeFromModules(pluginRoot, env, inspection.modules),
    issues: [],
    pluginRoot: inspection.pluginRoot,
  };
}
