import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createController } from '../service/controller.js';
import { turnFromRow } from '../service/opencode-db.js';
import { createOptInStore } from '../service/store.js';

function makeFakeBridge({ autoCapture = false, stats = null, ovError = null } = {}) {
  const hookStates = new Map();
  const sentBatches = [];
  const policyPatches = [];
  const commits = [];

  return {
    hostId: 'opencode',
    ovSessionId: (sid) => `oc-${sid}`,
    commitBody: { keep_recent_count: 0 },
    sentBatches,
    policyPatches,
    commits,
    hookStates,
    loadSessionConfig: () => ({
      autoCapture,
      autoRecall: true,
      commitTokenThreshold: 100_000,
      commitIdleSeconds: 1800,
      captureMaxLength: 24_000,
      captureAssistantTurns: true,
      captureToolMaxChars: 1_000_000,
      hookStateDir: '/tmp/unused',
    }),
    isCaptureEnabled: (cfg) => cfg.autoCapture !== false,
    buildCaptureMessage: (payload, role) => {
      if (role === 'user' && payload.content === 'ok') return null;
      return { role, parts: [{ type: 'text', text: payload.content || 'tool' }] };
    },
    makeClient: () => ({ fetchJSON: async () => ({ ok: true }), peerId: '' }),
    addAgentMessages: async (_fetch, ovSid, sends) => {
      sentBatches.push({ ovSid, sends });
      return { sent: sends.length, queued: 0, failed: 0, refused: 0 };
    },
    commitAgentSession: async (_fetch, ovSid) => {
      commits.push(ovSid);
      return { ok: true };
    },
    readHookState: async (_host, sid) => hookStates.get(sid) || { version: 1 },
    writeHookState: async (_host, sid, state) => { hookStates.set(sid, state); },
    withAgentHookLock: async (_host, _sid, fn) => fn('state.json'),
    sessionCommitPolicy: () => ({
      pending_token_threshold: 100_000,
      message_count_threshold: 0,
      idle_timeout_seconds: 1800,
      keep_recent_count: 0,
      min_commit_interval_seconds: 0,
    }),
    fetchSessionStats: async () => {
      if (ovError) return { ok: false, exists: false, stats: null, error: ovError };
      return { ok: true, exists: Boolean(stats), stats };
    },
    ensureCommitPolicy: async (_cfg, _dir, sid, state) => {
      const key = JSON.stringify({ pending_token_threshold: 100_000 });
      if (state.commitPolicy === key) return { ok: true, updated: false, policyKey: key };
      policyPatches.push(sid);
      return { ok: true, updated: true, policyKey: key };
    },
  };
}

function makeFakeDb(turnsRef) {
  return {
    readSessionTurns: (sessionId) => ({
      ok: true,
      value: {
        session: { id: sessionId, directory: '/chats/2026-12-22/session-1', parent_id: null },
        turns: turnsRef.current,
        messageIds: turnsRef.current.map((t) => t.turnId),
      },
    }),
  };
}

function makeFakeHost() {
  const marks = new Map();
  return {
    available: true,
    marks,
    setMark: async (target, mark) => {
      if (mark === null) marks.delete(target.sessionId);
      else marks.set(target.sessionId, mark);
      return { ok: true };
    },
  };
}

function assertValidStatusView(view) {
  assert.ok(view && typeof view === 'object');
  assert.ok(Array.isArray(view.rows) && view.rows.length <= 16);
  if (view.summary !== undefined) {
    assert.ok(typeof view.summary === 'string' && view.summary.length >= 1 && view.summary.length <= 60);
  }
  const rowIds = new Set();
  const controlIds = new Set();
  for (const row of view.rows) {
    assert.match(row.id, /^[a-z][a-z0-9-]{0,39}$/);
    assert.equal(rowIds.has(row.id), false, `duplicate row id ${row.id}`);
    rowIds.add(row.id);
    if (row.kind === 'line' && row.actions) {
      assert.ok(row.actions.length <= 2);
      for (const action of row.actions) {
        assert.match(action.id, /^[a-z][a-z0-9-]{0,39}$/);
        assert.equal(controlIds.has(action.id), false, `duplicate control id ${action.id}`);
        controlIds.add(action.id);
      }
    }
  }
}

test('turnFromRow extracts user text and assistant text/tool parts while dropping reasoning', () => {
  const u = turnFromRow({ id: 'm1', type: 'user', data: JSON.stringify({ text: 'hello world' }) });
  assert.deepEqual(u, { role: 'user', content: 'hello world', turnId: 'm1' });

  const a = turnFromRow(
    { id: 'm2', type: 'assistant', data: JSON.stringify({ content: [] }) },
    [
      { ordinal: 0, type: 'reasoning', data: JSON.stringify({ type: 'reasoning', text: 'secret thought' }) },
      { ordinal: 1, type: 'text', data: JSON.stringify({ type: 'text', text: 'reply text' }) },
      { ordinal: 2, type: 'tool', data: JSON.stringify({ type: 'tool', id: 'c1', name: 'shell', state: { status: 'completed', input: { cmd: 'ls' }, content: [{ type: 'text', text: 'file.txt' }] } }) },
    ],
  );
  assert.equal(a.role, 'assistant');
  assert.equal(a.turnId, 'm2');
  assert.equal(a.content, 'reply text');
  assert.equal(a.payload.content.length, 2);
  assert.equal(a.payload.content[1].output, 'file.txt');
});

test('chat session stays off until enabled, backfills full history on enable, syncs new turns incrementally, and respects pause/delete', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ov-chat-test-'));
  try {
    const store = createOptInStore({ storePath: path.join(dir, 'state.json') });
    const turnsRef = {
      current: [
        { role: 'user', content: 'first message', turnId: 'm1' },
        { role: 'user', content: 'ok', turnId: 'm2' },
        { role: 'assistant', content: 'first reply', turnId: 'm3', payload: { role: 'assistant', content: [{ type: 'text', text: 'first reply' }] } },
      ],
    };
    const bridge = makeFakeBridge({
      autoCapture: false,
      stats: { pending_tokens: 12_500, commit_count: 0, memories_extracted: { total: 0 }, auto_commit_policy: { pending_token_threshold: 100_000, idle_timeout_seconds: 1800 } },
    });
    const host = makeFakeHost();
    const controller = createController({ bridge, db: makeFakeDb(turnsRef), store, host });

    // Default OFF: turn-finished does nothing
    const offView = await controller.getStatus({ sessionId: 'ses_1', directory: '/chats/2026-12-22/session-1' });
    assertValidStatusView(offView);
    assert.equal(offView.summary, '未开启');
    await controller.handleSessionEvent({
      v: 1,
      requestId: 'r1',
      event: { id: 'e1', type: 'turn-finished', at: Date.now(), session: { id: 'ses_1', parentId: null }, project: { directory: '/chats/2026-12-22/session-1' }, linked: [] },
    });
    assert.equal(bridge.sentBatches.length, 0);
    assert.equal(host.marks.has('ses_1'), false);

    // Toggle ON: does NOT immediately upload; keeps unsent turns queued and sets quill-pen mark
    await controller.handleAction({ sessionId: 'ses_1', directory: '/chats/2026-12-22/session-1', id: 'toggle-capture', value: 'on' });
    assert.equal(bridge.sentBatches.length, 0);
    assert.equal(bridge.policyPatches.length, 0);
    assert.equal(host.marks.has('ses_1'), true);
    assert.equal(host.marks.get('ses_1').icon, 'quill-pen');

    const onView = await controller.getStatus({ sessionId: 'ses_1', directory: '/chats/2026-12-22/session-1' });
    assertValidStatusView(onView);
    assert.equal(onView.summary, '已开启 · 13k/100k');

    // New turn arrives: syncs queued history (m1, m3) + m4 without duplicating filtered m2
    turnsRef.current.push({ role: 'user', content: 'follow up question', turnId: 'm4' });
    await controller.handleSessionEvent({
      v: 1,
      requestId: 'r2',
      event: { id: 'e2', type: 'turn-finished', at: Date.now(), session: { id: 'ses_1', parentId: null }, project: { directory: '/chats/2026-12-22/session-1' }, linked: [] },
    });
    assert.equal(bridge.sentBatches.length, 1);
    assert.deepEqual(bridge.sentBatches[0].sends.map((s) => s.turn_id), ['m1', 'm3', 'm4']);
    assert.deepEqual(bridge.hookStates.get('ses_1').cursor.ids, ['m1', 'm2', 'm3', 'm4']);
    assert.equal(bridge.policyPatches.length, 1);

    // Manual commit commits and resets capturedSinceCommit
    await controller.handleAction({ sessionId: 'ses_1', directory: '/chats/2026-12-22/session-1', id: 'commit-now' });
    assert.deepEqual(bridge.commits, ['oc-ses_1']);
    assert.equal(bridge.hookStates.get('ses_1').capturedSinceCommit, 0);

    // Pause clears mark and stops future syncs while preserving cursor
    await controller.handleAction({ sessionId: 'ses_1', directory: '/chats/2026-12-22/session-1', id: 'toggle-capture', value: 'off' });
    assert.equal(host.marks.has('ses_1'), false);
    assert.deepEqual(bridge.hookStates.get('ses_1').cursor.ids, ['m1', 'm2', 'm3', 'm4']);
    turnsRef.current.push({ role: 'user', content: 'queued while paused', turnId: 'm5' });
    await controller.handleSessionEvent({
      v: 1,
      requestId: 'r3',
      event: { id: 'e3', type: 'turn-finished', at: Date.now(), session: { id: 'ses_1', parentId: null }, project: { directory: '/chats/2026-12-22/session-1' }, linked: [] },
    });
    assert.equal(bridge.sentBatches.length, 1);

    // Re-enable does NOT upload immediately; next turn-failed syncs ONLY m5 + m6 (never re-uploads m1..m4)
    await controller.handleAction({ sessionId: 'ses_1', directory: '/chats/2026-12-22/session-1', id: 'toggle-capture', value: 'on' });
    assert.equal(bridge.sentBatches.length, 1);
    turnsRef.current.push({ role: 'user', content: 'after resume failed turn', turnId: 'm6' });
    await controller.handleSessionEvent({
      v: 1,
      requestId: 'r4',
      event: { id: 'e4', type: 'turn-failed', at: Date.now(), session: { id: 'ses_1', parentId: null }, project: { directory: '/chats/2026-12-22/session-1' }, linked: [] },
    });
    assert.equal(bridge.sentBatches.length, 2);
    assert.deepEqual(bridge.sentBatches[1].sends.map((s) => s.turn_id), ['m5', 'm6']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('regular project directory renders native-auto mode with toggle switch and supports disable/restore', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ov-chat-test-'));
  try {
    const store = createOptInStore({ storePath: path.join(dir, 'state.json') });
    let captureEnabled = true;
    const bridge = makeFakeBridge({
      autoCapture: true,
      stats: { pending_tokens: 45_000, commit_count: 2, memories_extracted: { total: 5 } },
    });
    bridge.loadSessionConfig = () => ({
      autoCapture: captureEnabled,
      autoRecall: true,
      commitTokenThreshold: 100_000,
      commitIdleSeconds: 1800,
      captureMaxLength: 24_000,
      captureAssistantTurns: true,
      captureToolMaxChars: 1_000_000,
      hookStateDir: '/tmp/unused',
    });
    bridge.resolveProjectPolicyTarget = async (projDir) => ({
      kind: 'registry',
      root: projDir,
      key: `registry:${projDir}`,
      identityKey: 'remote:github.com/example/repo',
      filePath: path.join(dir, 'registry-repo.json'),
    });
    bridge.setProjectCaptureDisabled = async (projDir) => {
      captureEnabled = false;
      return { ok: true, target: await bridge.resolveProjectPolicyTarget(projDir) };
    };
    bridge.clearProjectCaptureDisabled = async (projDir) => {
      captureEnabled = true;
      return { ok: true, removed: true, target: await bridge.resolveProjectPolicyTarget(projDir) };
    };

    const controller = createController({ bridge, db: makeFakeDb({ current: [] }), store, host: makeFakeHost() });
    const view = await controller.getStatus({ sessionId: 'ses_proj', directory: '/Users/me/repo' });
    assertValidStatusView(view);
    assert.equal(view.summary, '自动 · 45k/100k');
    assert.equal(view.rows[0].actions[0].id, 'toggle-capture');
    assert.equal(view.rows[0].actions[0].checked, true);

    await controller.handleAction({ sessionId: 'ses_proj', directory: '/Users/me/repo', id: 'commit-now' });
    assert.deepEqual(bridge.commits, ['oc-ses_proj']);
    assert.equal(bridge.sentBatches.length, 0);

    // Toggle OFF switches project to opt-in-off with restore button
    await controller.handleAction({ sessionId: 'ses_proj', directory: '/Users/me/repo', id: 'toggle-capture', value: 'off' });
    const optInView = await controller.getStatus({ sessionId: 'ses_proj', directory: '/Users/me/repo' });
    assertValidStatusView(optInView);
    assert.equal(optInView.rows[0].badge.label, '已关闭');
    const policyRow = optInView.rows.find((r) => r.id === 'project-policy');
    assert.ok(policyRow);
    assert.equal(policyRow.actions[0].id, 'restore-project-auto');

    // Restore returns project to native-auto
    await controller.handleAction({ sessionId: 'ses_proj', directory: '/Users/me/repo', id: 'restore-project-auto' });
    const restoredView = await controller.getStatus({ sessionId: 'ses_proj', directory: '/Users/me/repo' });
    assertValidStatusView(restoredView);
    assert.equal(restoredView.summary, '自动 · 45k/100k');
    assert.equal(restoredView.rows.find((r) => r.id === 'project-policy'), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('self-check view distinguishes missing plugin from incompatible structure and compacts home path', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ov-chat-check-'));
  try {
    const store = createOptInStore({ storePath: path.join(dir, 'state.json') });
    const homePlugin = path.join(os.homedir(), '.config', 'opencode', 'plugins', 'openviking');

    const missingCtrl = createController({
      bridge: null,
      db: makeFakeDb({ current: [] }),
      store,
      host: makeFakeHost(),
      selfCheck: {
        ok: false,
        issues: [`OpenViking 插件目录不存在：${homePlugin}`],
        checks: {
          openvikingPlugin: { ok: false, code: 'missing_plugin', pluginRoot: homePlugin, issues: [`OpenViking 插件目录不存在：${homePlugin}`] },
          opencodeDb: { ok: true, code: 'ok', issues: [] },
        },
      },
    });
    const missingView = await missingCtrl.getStatus({ sessionId: 'ses_1', directory: '/tmp' });
    assertValidStatusView(missingView);
    assert.equal(missingView.rows[0].badge.label, '未安装插件');
    assert.doesNotMatch(missingView.rows[1].text, /上游升级/);
    assert.ok(missingView.rows[1].text.includes('~/.config/opencode/plugins/openviking'));

    const incompatCtrl = createController({
      bridge: null,
      db: makeFakeDb({ current: [] }),
      store,
      host: makeFakeHost(),
      selfCheck: {
        ok: false,
        issues: ['OpenViking lib/config.mjs 缺少导出函数：loadConfig'],
        checks: {
          openvikingPlugin: { ok: false, code: 'plugin_incompatible', pluginRoot: homePlugin, issues: ['OpenViking lib/config.mjs 缺少导出函数：loadConfig'] },
          opencodeDb: { ok: true, code: 'ok', issues: [] },
        },
      },
    });
    const incompatView = await incompatCtrl.getStatus({ sessionId: 'ses_1', directory: '/tmp' });
    assertValidStatusView(incompatView);
    assert.equal(incompatView.rows[0].badge.label, '自检失败');
    assert.match(incompatView.rows[1].text, /上游升级/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('extension-managed mode gives projects instant per-session pause and resume while chats stay default-off', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ov-chat-ext-'));
  try {
    const store = createOptInStore({ storePath: path.join(dir, 'state.json') });
    const turnsRef = {
      current: [
        { role: 'user', content: 'project question one', turnId: 'p1' },
        { role: 'assistant', content: 'project answer one', turnId: 'p2', payload: { role: 'assistant', content: [{ type: 'text', text: 'project answer one' }] } },
      ],
    };
    const bridge = makeFakeBridge({
      autoCapture: false,
      stats: { pending_tokens: 8_000, commit_count: 0, memories_extracted: { total: 0 } },
    });
    bridge.isPluginAutoCaptureDisabled = () => true;
    bridge.getDirectoryDefaultCapture = async (directory) => !directory.includes('/chats/');
    const host = makeFakeHost();
    const controller = createController({ bridge, db: makeFakeDb(turnsRef), store, host });

    // Project defaults ON (ext-auto-on) and syncs immediately on turn-finished
    const projView = await controller.getStatus({ sessionId: 'ses_p', directory: '/repo/app' });
    assertValidStatusView(projView);
    assert.equal(projView.rows[0].badge.label, '默认开启');
    assert.equal(projView.rows[0].actions[0].checked, true);
    await controller.handleSessionEvent({
      v: 1,
      requestId: 'r1',
      event: { id: 'e1', type: 'turn-finished', at: Date.now(), session: { id: 'ses_p', parentId: null }, project: { directory: '/repo/app' }, linked: [] },
    });
    assert.equal(bridge.sentBatches.length, 1);
    assert.deepEqual(bridge.sentBatches[0].sends.map((s) => s.turn_id), ['p1', 'p2']);

    // Pause project session -> stops syncing immediately on the very next turn
    await controller.handleAction({ sessionId: 'ses_p', directory: '/repo/app', id: 'toggle-capture', value: 'off' });
    const pausedView = await controller.getStatus({ sessionId: 'ses_p', directory: '/repo/app' });
    assertValidStatusView(pausedView);
    assert.equal(pausedView.summary, '已暂停');
    assert.equal(pausedView.rows[0].badge.label, '已关闭');
    turnsRef.current.push({ role: 'user', content: 'skip while paused', turnId: 'p3' });
    await controller.handleSessionEvent({
      v: 1,
      requestId: 'r2',
      event: { id: 'e2', type: 'turn-finished', at: Date.now(), session: { id: 'ses_p', parentId: null }, project: { directory: '/repo/app' }, linked: [] },
    });
    assert.equal(bridge.sentBatches.length, 1);

    // Resume project session -> does NOT upload immediately; next turn-finished syncs queued p3 + p4 without re-sending p1/p2
    await controller.handleAction({ sessionId: 'ses_p', directory: '/repo/app', id: 'toggle-capture', value: 'on' });
    assert.equal(bridge.sentBatches.length, 1);
    const resumedView = await controller.getStatus({ sessionId: 'ses_p', directory: '/repo/app' });
    assert.equal(resumedView.rows[0].badge.label, '默认开启');
    turnsRef.current.push({ role: 'user', content: 'after resume turn', turnId: 'p4' });
    await controller.handleSessionEvent({
      v: 1,
      requestId: 'r2b',
      event: { id: 'e2b', type: 'turn-finished', at: Date.now(), session: { id: 'ses_p', parentId: null }, project: { directory: '/repo/app' }, linked: [] },
    });
    assert.equal(bridge.sentBatches.length, 2);
    assert.deepEqual(bridge.sentBatches[1].sends.map((s) => s.turn_id), ['p3', 'p4']);

    // Chat session still defaults OFF and does not sync
    const chatView = await controller.getStatus({ sessionId: 'ses_c', directory: '/home/u/.config/openchamber/chats/2026-12-22/s1' });
    assertValidStatusView(chatView);
    assert.equal(chatView.summary, '未开启');
    await controller.handleSessionEvent({
      v: 1,
      requestId: 'r3',
      event: { id: 'e3', type: 'turn-finished', at: Date.now(), session: { id: 'ses_c', parentId: null }, project: { directory: '/home/u/.config/openchamber/chats/2026-12-22/s1' }, linked: [] },
    });
    assert.equal(bridge.sentBatches.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
