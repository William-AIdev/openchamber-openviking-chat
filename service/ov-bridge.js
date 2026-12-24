import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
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
      code: 'missing_plugin',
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

  return {
    ok: issues.length === 0,
    code: issues.length === 0 ? 'ok' : 'plugin_incompatible',
    pluginRoot,
    issues,
    modules,
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readJsonFile(filePath) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, filePath);
  try { chmodSync(filePath, 0o600); } catch {}
}

function cleanupEmptyDir(dirPath) {
  try { rmdirSync(dirPath); } catch {}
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

  let workspaceHelpersPromise = null;
  async function loadWorkspaceHelpers() {
    if (!workspaceHelpersPromise) {
      workspaceHelpersPromise = (async () => {
        const [identityMod, registryMod, pluginCfgMod] = await Promise.all([
          import(toFileUrl(pluginRoot, 'lib/shared/workspace-identity.mjs')),
          import(toFileUrl(pluginRoot, 'lib/shared/workspace-registry.mjs')),
          import(toFileUrl(pluginRoot, 'lib/shared/plugin-config.mjs')),
        ]);
        if (
          typeof identityMod.findWorkspaceRoot !== 'function'
          || typeof identityMod.resolveWorkspaceIdentity !== 'function'
          || typeof registryMod.entryPath !== 'function'
          || typeof registryMod.identityKey !== 'function'
        ) {
          throw new Error('OpenViking workspace registry helpers unavailable');
        }
        return {
          findWorkspaceRoot: identityMod.findWorkspaceRoot,
          resolveWorkspaceIdentity: identityMod.resolveWorkspaceIdentity,
          entryPath: registryMod.entryPath,
          identityKey: registryMod.identityKey,
          resolveWorkspaceSettings: typeof pluginCfgMod.resolveWorkspaceSettings === 'function'
            ? pluginCfgMod.resolveWorkspaceSettings
            : null,
        };
      })().catch((error) => {
        workspaceHelpersPromise = null;
        throw error;
      });
    }
    return workspaceHelpersPromise;
  }

  function isPluginAutoCaptureDisabled(cfg) {
    const rawEnv = String(env.OPENVIKING_AUTO_CAPTURE ?? '').trim().toLowerCase();
    if (rawEnv === '0' || rawEnv === 'false' || rawEnv === 'no') return true;
    if (rawEnv === '1' || rawEnv === 'true' || rawEnv === 'yes') return false;
    const cliPath = cfg?.cliConfigPath || path.join(os.homedir(), '.openviking', 'ovcli.conf');
    const cli = readJsonFile(cliPath);
    if (!cli || !isPlainObject(cli.plugin)) return false;
    const scoped = cli.plugin.opencode;
    if (isPlainObject(scoped)) {
      if (scoped.autoCapture === false || scoped.syncTurns === false) return true;
      if (scoped.autoCapture === true || scoped.syncTurns === true) return false;
    }
    if (cli.plugin.autoCapture === false || cli.plugin.syncTurns === false) return true;
    return false;
  }

  async function getDirectoryDefaultCapture(directory, cfg) {
    const dir = String(directory || '').trim();
    if (!dir) return false;
    try {
      const helpers = await loadWorkspaceHelpers();
      if (helpers.resolveWorkspaceSettings) {
        const ws = helpers.resolveWorkspaceSettings(dir, env);
        if (ws?.settings?.autoCapture === false) return false;
        if (ws?.settings?.autoCapture === true) return true;
        return true;
      }
    } catch {
      // Fall back to resolved config when workspace settings helper is unavailable.
    }
    return isCaptureEnabled(cfg);
  }

  async function resolveProjectPolicyTarget(directory) {
    const dir = String(directory || '').trim();
    if (!dir) return null;
    try {
      const helpers = await loadWorkspaceHelpers();
      const ws = helpers.findWorkspaceRoot(dir, env);
      if (ws?.root) {
        const identity = helpers.resolveWorkspaceIdentity({ cwd: dir, env });
        const key = helpers.identityKey(identity);
        const filePath = helpers.entryPath(ws.root, env, identity);
        return {
          kind: 'registry',
          root: ws.root,
          key: `registry:${filePath}`,
          identityKey: key && key !== 'path' ? key : '',
          filePath,
        };
      }
    } catch {
      // Fall back to project-local config if workspace helpers aren't available.
    }
    const filePath = path.join(dir, '.openviking', 'config.local.json');
    return {
      kind: 'local-file',
      root: dir,
      key: `local-file:${path.resolve(filePath)}`,
      identityKey: '',
      filePath,
    };
  }

  async function setProjectCaptureDisabled(directory) {
    const target = await resolveProjectPolicyTarget(directory);
    if (!target) return { ok: false, error: '当前会话缺少项目目录' };
    try {
      const existing = readJsonFile(target.filePath);
      const base = existing && existing.version === 1 ? { ...existing } : { version: 1 };
      if (target.kind === 'registry') {
        if (target.identityKey && !base.identity) base.identity = target.identityKey;
        const settings = isPlainObject(base.settings) ? { ...base.settings } : {};
        const capture = isPlainObject(settings.capture) ? { ...settings.capture } : {};
        capture.enabled = false;
        settings.capture = capture;
        base.settings = settings;
      } else {
        const capture = isPlainObject(base.capture) ? { ...base.capture } : {};
        capture.enabled = false;
        base.capture = capture;
      }
      writeJsonAtomic(target.filePath, base);
      return { ok: true, target };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async function clearProjectCaptureDisabled(directory, savedTarget = null) {
    const target = savedTarget?.filePath
      ? savedTarget
      : await resolveProjectPolicyTarget(directory);
    if (!target?.filePath) return { ok: false, error: '无法定位项目配置' };
    if (!existsSync(target.filePath)) return { ok: true, removed: false, target };
    try {
      const existing = readJsonFile(target.filePath);
      if (!existing) return { ok: true, removed: false, target };
      const next = { ...existing };
      if (target.kind === 'registry') {
        if (isPlainObject(next.settings)) {
          const settings = { ...next.settings };
          if (isPlainObject(settings.capture)) {
            const capture = { ...settings.capture };
            delete capture.enabled;
            if (Object.keys(capture).length === 0) delete settings.capture;
            else settings.capture = capture;
          }
          if (Object.keys(settings).length === 0) delete next.settings;
          else next.settings = settings;
        }
        const remainingKeys = Object.keys(next).filter((k) => k !== 'version' && k !== 'identity');
        if (remainingKeys.length === 0) {
          unlinkSync(target.filePath);
          return { ok: true, removed: true, deletedFile: true, target };
        }
      } else {
        if (isPlainObject(next.capture)) {
          const capture = { ...next.capture };
          delete capture.enabled;
          if (Object.keys(capture).length === 0) delete next.capture;
          else next.capture = capture;
        }
        const remainingKeys = Object.keys(next).filter((k) => k !== 'version');
        if (remainingKeys.length === 0) {
          unlinkSync(target.filePath);
          cleanupEmptyDir(path.dirname(target.filePath));
          return { ok: true, removed: true, deletedFile: true, target };
        }
      }
      writeJsonAtomic(target.filePath, next);
      return { ok: true, removed: true, deletedFile: false, target };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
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
    resolveProjectPolicyTarget,
    setProjectCaptureDisabled,
    clearProjectCaptureDisabled,
    isPluginAutoCaptureDisabled,
    getDirectoryDefaultCapture,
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
      code: inspection.code,
      bridge: null,
      issues: inspection.issues,
      pluginRoot: inspection.pluginRoot,
    };
  }
  return {
    ok: true,
    code: 'ok',
    bridge: buildBridgeFromModules(pluginRoot, env, inspection.modules),
    issues: [],
    pluginRoot: inspection.pluginRoot,
  };
}
