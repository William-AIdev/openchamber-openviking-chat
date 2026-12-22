import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildSidebarMark, buildStatusView } from '../service/view.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

async function loadSdk() {
  const sdkDir = process.env.OPENCHAMBER_SDK_DIR || path.join(ROOT, 'node_modules', '@openchamber', 'sdk');
  const mainEntry = path.join(sdkDir, 'dist', 'index.js');
  const schemasEntry = path.join(sdkDir, 'dist', 'schemas.js');
  if (!existsSync(mainEntry) || !existsSync(schemasEntry)) return null;
  const [main, schemas] = await Promise.all([
    import(pathToFileURL(mainEntry).href),
    import(pathToFileURL(schemasEntry).href),
  ]);
  return { ...main, ...schemas };
}

test('validates manifest, every status view state, and sidebar marks against @openchamber/sdk/schemas', async (t) => {
  const sdk = await loadSdk();
  if (!sdk) {
    t.skip('Set OPENCHAMBER_SDK_DIR to an installed @openchamber/sdk package to run strict schema validation.');
    return;
  }

  const pkg = readFileSync(path.join(ROOT, 'package.json'), 'utf8');
  const manifestRes = sdk.parseManifestJson(pkg);
  assert.equal(manifestRes.ok, true, JSON.stringify(manifestRes));

  const cases = [
    ['dependencyError', { sessionId: 'ses_1', dependencyError: '缺少 lib/config.mjs；表 session_v2 缺少列 directory' }],
    ['dependencyError missing_plugin', { sessionId: 'ses_1', dependencyError: 'OpenViking 插件目录不存在：/home/user/.config/opencode/plugins/openviking', selfCheck: { ok: false, issues: ['OpenViking 插件目录不存在：/home/user/.config/opencode/plugins/openviking'], checks: { openvikingPlugin: { ok: false, code: 'missing_plugin', pluginRoot: '/home/user/.config/opencode/plugins/openviking', issues: ['OpenViking 插件目录不存在：/home/user/.config/opencode/plugins/openviking'] }, opencodeDb: { ok: true, code: 'ok', issues: [] } } } }],
    ['dependencyError missing_db', { sessionId: 'ses_1', dependencyError: 'OpenCode 数据库不存在：/home/user/.local/share/opencode/opencode.db', selfCheck: { ok: false, issues: ['OpenCode 数据库不存在：/home/user/.local/share/opencode/opencode.db'], checks: { openvikingPlugin: { ok: true, code: 'ok', issues: [] }, opencodeDb: { ok: false, code: 'missing_db', dbPath: '/home/user/.local/share/opencode/opencode.db', issues: ['OpenCode 数据库不存在：/home/user/.local/share/opencode/opencode.db'] } } } }],
    ['dependencyError multi', { sessionId: 'ses_1', dependencyError: 'a；b', selfCheck: { ok: false, issues: ['OpenViking 插件缺少文件：lib/config.mjs', 'opencode.db 缺少表 session_v2'], checks: { openvikingPlugin: { ok: false, code: 'plugin_incompatible', issues: ['OpenViking 插件缺少文件：lib/config.mjs'] }, opencodeDb: { ok: false, code: 'db_incompatible', issues: ['opencode.db 缺少表 session_v2'] } } } }],
    ['draft', { sessionId: null }],
    ['opt-in-off clean', { sessionId: 'ses_1', mode: 'opt-in-off', busy: false, thresholdTokens: 100_000, idleSeconds: 1800, ovStats: null, ovError: null, notice: null, unsentCount: 0 }],
    ['opt-in-off projectOverride', { sessionId: 'ses_1', mode: 'opt-in-off', busy: false, thresholdTokens: 100_000, idleSeconds: 1800, ovStats: null, ovError: null, notice: null, unsentCount: 0, projectOverride: { kind: 'registry' } }],
    ['opt-in-off stats+notice', { sessionId: 'ses_1', mode: 'opt-in-off', busy: true, thresholdTokens: 100_000, idleSeconds: 1800, ovStats: { pending_tokens: 39_000, commit_count: 2, memories_extracted: { total: 5 }, auto_commit_policy: { pending_token_threshold: 100_000, idle_timeout_seconds: 1800 } }, ovError: null, notice: { text: '已暂停自动抽取', tone: 'muted' }, unsentCount: 3 }],
    ['opt-in-off ovError', { sessionId: 'ses_1', mode: 'opt-in-off', busy: false, thresholdTokens: 100_000, idleSeconds: 1800, ovStats: null, ovError: 'ECONNREFUSED', notice: null, unsentCount: 1 }],
    ['opt-in-on normal', { sessionId: 'ses_1', mode: 'opt-in-on', busy: false, thresholdTokens: 100_000, idleSeconds: 1800, ovStats: { pending_tokens: 12_500, commit_count: 1, memories_extracted: { total: 2 }, auto_commit_policy: { pending_token_threshold: 100_000, idle_timeout_seconds: 1800 } }, ovError: null, notice: null, unsentCount: 0 }],
    ['opt-in-on projectOverride', { sessionId: 'ses_1', mode: 'opt-in-on', busy: false, thresholdTokens: 100_000, idleSeconds: 1800, ovStats: { pending_tokens: 12_500, commit_count: 1, memories_extracted: { total: 2 } }, ovError: null, notice: null, unsentCount: 0, projectOverride: { kind: 'local-file' } }],
    ['opt-in-off sessionPaused', { sessionId: 'ses_1', mode: 'opt-in-off', busy: false, thresholdTokens: 100_000, idleSeconds: 1800, ovStats: null, ovError: null, notice: null, unsentCount: 2, sessionPaused: true }],
    ['ext-auto-on normal', { sessionId: 'ses_1', mode: 'ext-auto-on', busy: false, thresholdTokens: 100_000, idleSeconds: 1800, ovStats: { pending_tokens: 20_000, commit_count: 1, memories_extracted: { total: 3 } }, ovError: null, notice: null, unsentCount: 0 }],
    ['ext-auto-on ovError+notice', { sessionId: 'ses_1', mode: 'ext-auto-on', busy: true, thresholdTokens: 100_000, idleSeconds: 1800, ovStats: null, ovError: 'offline', notice: { text: '已恢复本会话自动抽取（立即生效）', tone: 'info' }, unsentCount: 1 }],
    ['opt-in-on high+busy+notice', { sessionId: 'ses_1', mode: 'opt-in-on', busy: true, thresholdTokens: 100_000, idleSeconds: 1800, ovStats: { pending_tokens: 92_000, commit_count: 3, memories_extracted: { total: 10 }, auto_commit_policy: { pending_token_threshold: 100_000, idle_timeout_seconds: 1800 } }, ovError: null, notice: { text: '已开启并补传 12 条历史消息', tone: 'info' }, unsentCount: 2 }],
    ['opt-in-on ovError', { sessionId: 'ses_1', mode: 'opt-in-on', busy: false, thresholdTokens: 100_000, idleSeconds: 1800, ovStats: null, ovError: 'timeout', notice: null, unsentCount: 4 }],
    ['native-auto normal', { sessionId: 'ses_1', mode: 'native-auto', busy: false, thresholdTokens: 100_000, idleSeconds: 1800, ovStats: { pending_tokens: 45_000, commit_count: 2, memories_extracted: { total: 5 } }, ovError: null, notice: null, unsentCount: 0 }],
    ['native-auto ovError+notice', { sessionId: 'ses_1', mode: 'native-auto', busy: true, thresholdTokens: 100_000, idleSeconds: 1800, ovStats: null, ovError: 'offline', notice: { text: '已提交抽取任务', tone: 'info' }, unsentCount: 0 }],
  ];

  for (const [name, input] of cases) {
    const view = buildStatusView(input);
    const parsed = sdk.guestStatusViewSchema.safeParse(view);
    assert.equal(parsed.success, true, `${name}: ${JSON.stringify(parsed.error?.issues)}`);
  }

  for (const input of [
    { thresholdTokens: 100_000, ovStats: { pending_tokens: 5_000, commit_count: 0 }, ovError: null },
    { thresholdTokens: 100_000, ovStats: { pending_tokens: 0, commit_count: 1 }, ovError: null },
    { thresholdTokens: 100_000, ovStats: null, ovError: 'offline' },
  ]) {
    const mark = buildSidebarMark(input);
    assert.match(mark.icon, sdk.GUEST_STATUS_VIEW_ICON);
    assert.ok(sdk.GUEST_TONES.includes(mark.tone));
    assert.ok(mark.text.length >= 1 && mark.text.length <= sdk.SERVICE_MARK_TEXT_MAX);
  }
});
