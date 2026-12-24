import { buildSidebarMark, buildStatusView, compactDisplayPaths } from './view.js';

const STATS_CACHE_TTL_MS = 2_000;
const NOTICE_TTL_MS = 12_000;
const LOCK_WAIT_MS = 15_000;
const STALE_LOCK_MS = 60_000;
const LOCK_HEARTBEAT_MS = 10_000;

function settledTurns(messages, settledSends) {
  let sends = 0;
  for (let index = 0; index < messages.length; index += 1) {
    if (!messages[index]) continue;
    if (sends === settledSends) return index;
    sends += 1;
  }
  return messages.length;
}

function isAuthFailure(result) {
  const status = Number(result?.status || 0);
  return status === 401 || status === 403;
}

function buildPendingSentSet(cursor, turns) {
  const sent = new Set(Array.isArray(cursor?.ids) ? cursor.ids : []);
  if (cursor?.after) {
    const idx = turns.findIndex((turn) => turn?.turnId === cursor.after);
    if (idx >= 0) {
      for (const turn of turns.slice(0, idx + 1)) {
        if (turn?.turnId) sent.add(turn.turnId);
      }
    }
  }
  return sent;
}

function noopLog() {}

export function createController({ bridge, db, store, host, selfCheck = { ok: true, issues: [] }, log = noopLog }) {
  const statsCache = new Map();
  const notices = new Map();
  const busySessions = new Set();
  const queues = new Map();
  const lastSentMarks = new Map();
  const dependencyError = selfCheck && selfCheck.ok === false
    ? (Array.isArray(selfCheck.issues) && selfCheck.issues.length > 0 ? selfCheck.issues.join('；') : '未知依赖错误')
    : null;
  const usable = Boolean(bridge) && !dependencyError;

  function runExclusive(sessionId, task) {
    const prev = queues.get(sessionId) || Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      busySessions.add(sessionId);
      try {
        return await task();
      } finally {
        busySessions.delete(sessionId);
      }
    });
    queues.set(sessionId, run);
    run.finally(() => {
      if (queues.get(sessionId) === run) queues.delete(sessionId);
    });
    return run;
  }

  function setNotice(sessionId, text, tone = 'info') {
    notices.set(sessionId, { text, tone, expiresAt: Date.now() + NOTICE_TTL_MS });
  }

  function getNotice(sessionId) {
    const entry = notices.get(sessionId);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      notices.delete(sessionId);
      return null;
    }
    return entry;
  }

  function resolveDirectory(sessionId, givenDirectory) {
    if (givenDirectory) return givenDirectory;
    const saved = store.get(sessionId)?.directory || store.getPaused?.(sessionId)?.directory;
    if (saved) return saved;
    const read = typeof db.readSessionMessageIds === 'function'
      ? db.readSessionMessageIds(sessionId)
      : db.readSessionTurns(sessionId);
    return read.ok ? (read.value.session?.directory || '') : '';
  }

  function getSessionMode(sessionId, cfg) {
    if (store.isEnabled(sessionId)) return 'opt-in-on';
    if (!bridge.isCaptureEnabled(cfg)) return 'opt-in-off';
    return 'native-auto';
  }

  async function resolveCapturePolicy(sessionId, directory, cfg) {
    const extensionManaged = typeof bridge.isPluginAutoCaptureDisabled === 'function'
      && bridge.isPluginAutoCaptureDisabled(cfg);
    if (!extensionManaged) {
      const defaultOn = bridge.isCaptureEnabled(cfg);
      const enabled = Boolean(store.isEnabled(sessionId));
      const mode = getSessionMode(sessionId, cfg);
      return { extensionManaged: false, defaultOn, mode, shouldSync: enabled, sessionPaused: false };
    }
    const defaultOn = typeof bridge.getDirectoryDefaultCapture === 'function'
      ? await bridge.getDirectoryDefaultCapture(directory, cfg)
      : bridge.isCaptureEnabled(cfg);
    const paused = Boolean(store.isPaused?.(sessionId));
    const enabled = Boolean(store.isEnabled(sessionId));
    if (paused) {
      return { extensionManaged: true, defaultOn, mode: 'opt-in-off', shouldSync: false, sessionPaused: true };
    }
    if (enabled) {
      return { extensionManaged: true, defaultOn, mode: 'opt-in-on', shouldSync: true, sessionPaused: false };
    }
    if (defaultOn) {
      return { extensionManaged: true, defaultOn, mode: 'ext-auto-on', shouldSync: true, sessionPaused: false };
    }
    return { extensionManaged: true, defaultOn, mode: 'opt-in-off', shouldSync: false, sessionPaused: false };
  }

  async function getStats(cfg, directory, sessionId, { force = false } = {}) {
    const cached = statsCache.get(sessionId);
    if (!force && cached && Date.now() - cached.at < STATS_CACHE_TTL_MS) {
      return cached;
    }
    const res = await bridge.fetchSessionStats(cfg, directory, sessionId);
    const entry = {
      at: Date.now(),
      ok: res.ok,
      exists: res.exists,
      stats: res.stats,
      error: res.ok ? null : (res.error || 'request failed'),
    };
    statsCache.set(sessionId, entry);
    return entry;
  }

  async function countUnsentTurns(sessionId, cfg, items) {
    try {
      const normalized = (Array.isArray(items) ? items : [])
        .map((item) => (typeof item === 'string' ? { turnId: item } : item))
        .filter((item) => item?.turnId);
      const state = await bridge.readHookState(bridge.hostId, sessionId, cfg);
      const sent = buildPendingSentSet(state?.cursor, normalized);
      return normalized.filter((turn) => !sent.has(turn.turnId)).length;
    } catch {
      return 0;
    }
  }

  async function countUnsentFromDb(sessionId, cfg) {
    if (typeof db.readSessionMessageIds === 'function') {
      const read = db.readSessionMessageIds(sessionId);
      if (read.ok) {
        return countUnsentTurns(sessionId, cfg, read.value.messageIds);
      }
      return 0;
    }
    const read = db.readSessionTurns(sessionId);
    if (read.ok) {
      return countUnsentTurns(sessionId, cfg, read.value.turns);
    }
    return 0;
  }

  async function setMarkDedup(sessionId, mark, { force = false } = {}) {
    if (!host.available) return;
    const serialized = JSON.stringify(mark);
    if (!force && lastSentMarks.get(sessionId) === serialized) {
      return;
    }
    const res = await host.setMark({ sessionId }, mark);
    if (res?.ok !== false) {
      lastSentMarks.set(sessionId, serialized);
    }
  }

  async function refreshMark(sessionId, directory, { force = false } = {}) {
    if (!host.available) return;
    if (!store.isEnabled(sessionId)) {
      await setMarkDedup(sessionId, null, { force });
      return;
    }
    const dir = resolveDirectory(sessionId, directory);
    const cfg = bridge.loadSessionConfig(dir);
    const statsEntry = await getStats(cfg, dir, sessionId, { force: false });
    const mark = buildSidebarMark({
      thresholdTokens: cfg.commitTokenThreshold,
      ovStats: statsEntry.stats,
      ovError: statsEntry.ok ? null : statsEntry.error,
    });
    await setMarkDedup(sessionId, mark, { force });
  }

  async function restoreMarks() {
    if (!host.available || !usable) return;
    for (const entry of store.list()) {
      try {
        await refreshMark(entry.sessionId, entry.directory || '', { force: true });
      } catch (error) {
        log('restore_mark_failed', { sessionId: entry.sessionId, error: error?.message || String(error) });
      }
    }
  }

  async function syncSessionInternal(sessionId, directory, { applyPolicy = true, reason = 'sync' } = {}) {
    const read = db.readSessionTurns(sessionId);
    if (!read.ok) {
      return { ok: false, error: read.error, sent: 0, queued: 0, failed: 0, totalPending: 0 };
    }
    const dir = directory || read.value.session?.directory || store.get(sessionId)?.directory || '';
    const cfg = bridge.loadSessionConfig(dir);
    const { fetchJSON, peerId } = bridge.makeClient(cfg, dir);
    const ovSid = bridge.ovSessionId(sessionId);
    const allTurns = read.value.turns;

    let outcome = { ok: true, sent: 0, queued: 0, failed: 0, held: 0, totalPending: 0, policyUpdated: false, error: null };

    const locked = await bridge.withAgentHookLock(bridge.hostId, sessionId, async () => {
      const prevState = await bridge.readHookState(bridge.hostId, sessionId, cfg);
      const sentIds = buildPendingSentSet(prevState?.cursor, allTurns);
      const pendingTurns = allTurns.filter((turn) => turn?.turnId && !sentIds.has(turn.turnId));
      outcome.totalPending = pendingTurns.length;

      const messages = pendingTurns.map((turn) => {
        const message = bridge.buildCaptureMessage(
          turn.payload || { role: turn.role, content: turn.content },
          turn.role,
          cfg,
        );
        if (!message) return null;
        return {
          ...message,
          ...(turn.turnId ? { turn_id: turn.turnId } : {}),
        };
      });

      const sends = messages.filter(Boolean);
      let sent = 0;
      let queued = 0;
      let failed = 0;
      let settled = messages.length;

      if (sends.length > 0) {
        const result = await bridge.addAgentMessages(fetchJSON, ovSid, sends, peerId, { ...cfg, queue: true });
        sent = result.sent || 0;
        queued = result.queued || 0;
        failed = result.failed || 0;
        const taken = sent + queued + (isAuthFailure(result) ? 0 : (result.refused || 0));
        settled = settledTurns(messages, taken);
        outcome = {
          ...outcome,
          sent,
          queued,
          failed,
          held: Math.max(0, sends.length - taken),
          error: result.lastError?.message || (failed > 0 ? `发送失败 (${failed} 条)` : null),
        };
      }

      const newlySettledIds = pendingTurns.slice(0, settled).map((turn) => turn.turnId).filter(Boolean);
      const nextCursorIds = [...sentIds];
      for (const id of newlySettledIds) {
        if (!sentIds.has(id)) nextCursorIds.push(id);
      }

      let nextState = {
        ...prevState,
        ...(newlySettledIds.length > 0 || prevState?.cursor?.after ? { cursor: { ids: nextCursorIds } } : {}),
        capturedSinceCommit: Number(prevState?.capturedSinceCommit || 0) + sent + queued,
      };

      if (applyPolicy) {
        const statsCheck = sent > 0
          ? { ok: true, exists: true }
          : await getStats(cfg, dir, sessionId, { force: true });
        if (statsCheck.ok && statsCheck.exists) {
          const policyRes = await bridge.ensureCommitPolicy(cfg, dir, sessionId, nextState);
          if (policyRes.ok) {
            nextState = { ...nextState, commitPolicy: policyRes.policyKey };
            outcome.policyUpdated = policyRes.updated;
          } else {
            log('commit_policy_failed', { sessionId, reason, error: policyRes.error });
          }
        }
      }

      if (newlySettledIds.length > 0 || prevState?.cursor?.after || nextState.commitPolicy !== prevState?.commitPolicy || sent + queued > 0) {
        await bridge.writeHookState(bridge.hostId, sessionId, nextState, cfg);
      }
      return true;
    }, {
      hookStateDir: cfg.hookStateDir,
      waitMs: LOCK_WAIT_MS,
      staleMs: STALE_LOCK_MS,
      heartbeatMs: LOCK_HEARTBEAT_MS,
    });

    if (!locked) {
      return { ok: false, error: '锁等待超时，稍后重试', sent: 0, queued: 0, failed: 0, totalPending: 0 };
    }

    if (store.isEnabled(sessionId) && (outcome.sent > 0 || outcome.queued > 0)) {
      store.patch(sessionId, { lastSyncedAt: Date.now(), ...(dir ? { directory: dir } : {}) });
    }
    statsCache.delete(sessionId);
    log('sync', { sessionId, reason, sent: outcome.sent, queued: outcome.queued, failed: outcome.failed });
    return outcome;
  }

  async function commitSessionInternal(sessionId, directory, { syncFirst = true, reason = 'manual' } = {}) {
    const dir = resolveDirectory(sessionId, directory);
    const cfg = bridge.loadSessionConfig(dir);
    let syncRes = { ok: true, sent: 0, queued: 0, failed: 0 };
    if (syncFirst) {
      syncRes = await syncSessionInternal(sessionId, dir, { applyPolicy: true, reason });
      if (!syncRes.ok) {
        setNotice(sessionId, `同步失败：${syncRes.error}`, 'error');
        return { ok: false, message: `同步失败：${syncRes.error}` };
      }
      if (syncRes.failed > 0 && syncRes.sent === 0 && syncRes.queued === 0) {
        setNotice(sessionId, `同步失败：${syncRes.error || '请检查 OpenViking 服务'}`, 'error');
        return { ok: false, message: `同步失败：${syncRes.error || '请检查 OpenViking 服务'}` };
      }
    }

    const { fetchJSON } = bridge.makeClient(cfg, dir);
    const ovSid = bridge.ovSessionId(sessionId);
    const locked = await bridge.withAgentHookLock(bridge.hostId, sessionId, async () => {
      const prevState = await bridge.readHookState(bridge.hostId, sessionId, cfg);
      const committed = await bridge.commitAgentSession(fetchJSON, ovSid, (msg, meta) => log(msg, meta), bridge.commitBody, cfg);
      if (committed?.ok || committed?.pendingQueued) {
        await bridge.writeHookState(bridge.hostId, sessionId, { ...prevState, capturedSinceCommit: 0 }, cfg);
      }
      return committed;
    }, {
      hookStateDir: cfg.hookStateDir,
      waitMs: LOCK_WAIT_MS,
      staleMs: STALE_LOCK_MS,
      heartbeatMs: LOCK_HEARTBEAT_MS,
    });

    if (!locked) {
      setNotice(sessionId, '等待会话锁超时，请重试', 'warning');
      return { ok: false, message: '等待会话锁超时，请重试' };
    }

    statsCache.delete(sessionId);

    if (locked.ok) {
      if (store.isEnabled(sessionId)) {
        store.patch(sessionId, { lastCommittedAt: Date.now() });
      }
      const syncedHint = syncRes.sent > 0 ? `（先同步 ${syncRes.sent} 条）` : '';
      setNotice(sessionId, `已提交抽取任务${syncedHint}`, 'info');
      await refreshMark(sessionId, dir);
      return { ok: true, committed: true };
    }

    if (locked.pendingQueued) {
      setNotice(sessionId, 'OpenViking 暂不可达，已加入离线队列等待重放', 'warning');
      await refreshMark(sessionId, dir);
      return { ok: true, queued: true };
    }

    if (locked.status === 404) {
      setNotice(sessionId, '当前还没有可抽取的新消息', 'muted');
      return { ok: true, empty: true };
    }

    const msg = locked.error?.message || `抽取请求失败 (HTTP ${locked.status || 0})`;
    setNotice(sessionId, msg, 'error');
    return { ok: false, message: msg };
  }

  async function enableSession(sessionId, directory) {
    return runExclusive(sessionId, async () => {
      const dir = resolveDirectory(sessionId, directory);
      const cfg = bridge.loadSessionConfig(dir);
      const extensionManaged = typeof bridge.isPluginAutoCaptureDisabled === 'function'
        && bridge.isPluginAutoCaptureDisabled(cfg);
      const defaultOn = extensionManaged && typeof bridge.getDirectoryDefaultCapture === 'function'
        ? await bridge.getDirectoryDefaultCapture(dir, cfg)
        : false;
      store.setPaused?.(sessionId, null);
      if (!(extensionManaged && defaultOn && !store.isEnabled(sessionId))) {
        store.setEnabled(sessionId, { directory: dir });
      }
      const unsentCount = await countUnsentFromDb(sessionId, cfg);
      if (unsentCount > 0) {
        setNotice(sessionId, `已开启自动抽取（待同步 ${unsentCount} 条，将在下轮对话结束或手动抽取时同步）`, 'info');
      } else {
        setNotice(sessionId, extensionManaged && defaultOn ? '已恢复本会话自动抽取（立即生效）' : '已开启自动抽取，后续对话结束后将自动同步', 'info');
      }
      await refreshMark(sessionId, dir);
      return { ok: true, unsentCount };
    });
  }

  async function pauseSession(sessionId, directory) {
    return runExclusive(sessionId, async () => {
      const dir = resolveDirectory(sessionId, directory);
      const cfg = bridge.loadSessionConfig(dir);
      const extensionManaged = typeof bridge.isPluginAutoCaptureDisabled === 'function'
        && bridge.isPluginAutoCaptureDisabled(cfg);
      const defaultOn = extensionManaged && typeof bridge.getDirectoryDefaultCapture === 'function'
        ? await bridge.getDirectoryDefaultCapture(dir, cfg)
        : false;
      store.setEnabled(sessionId, null);
      if (extensionManaged && defaultOn) {
        store.setPaused?.(sessionId, { directory: dir });
        setNotice(sessionId, '已暂停本会话抽取（立即生效，不影响项目其他会话）', 'muted');
      } else {
        store.setPaused?.(sessionId, null);
        setNotice(sessionId, '已暂停自动抽取（保留已同步进度）', 'muted');
      }
      statsCache.delete(sessionId);
      await setMarkDedup(sessionId, null);
      return { ok: true };
    });
  }

  async function resolveProjectOverride(directory, cfg, policy = null) {
    const defaultOn = policy ? policy.defaultOn : bridge.isCaptureEnabled(cfg);
    if (!directory || defaultOn) return null;
    if (typeof bridge.resolveProjectPolicyTarget !== 'function') return null;
    const target = await bridge.resolveProjectPolicyTarget(directory);
    if (!target?.key) return null;
    const saved = store.getDisabledProject?.(target.key);
    if (!saved) return null;
    return {
      key: target.key,
      kind: saved.kind || target.kind,
      filePath: saved.filePath || target.filePath,
    };
  }

  async function disableProjectCapture(sessionId, directory) {
    return runExclusive(sessionId, async () => {
      const dir = resolveDirectory(sessionId, directory);
      if (typeof bridge.setProjectCaptureDisabled !== 'function') {
        return { ok: false, message: '当前 OpenViking 插件版本不支持项目级开关' };
      }
      const res = await bridge.setProjectCaptureDisabled(dir);
      if (!res?.ok) {
        const msg = res?.error || '写入项目配置失败';
        setNotice(sessionId, `关闭项目自动抽取失败：${msg}`, 'error');
        return { ok: false, message: msg };
      }
      store.setDisabledProject?.(res.target.key, {
        kind: res.target.kind,
        filePath: res.target.filePath,
        directory: dir,
      });
      store.setEnabled(sessionId, null);
      statsCache.delete(sessionId);
      await setMarkDedup(sessionId, null);
      const where = res.target.kind === 'registry' ? '本机项目配置' : '目录本地配置';
      setNotice(sessionId, `已关闭项目默认自动抽取（写入${where}，不改仓库）；重启 OpenCode / 重载项目后完全生效，此后可按会话开启。`, 'info');
      log('project_capture_disabled', { sessionId, directory: dir, kind: res.target.kind });
      return { ok: true, target: res.target };
    });
  }

  async function restoreProjectCapture(sessionId, directory) {
    return runExclusive(sessionId, async () => {
      const dir = resolveDirectory(sessionId, directory);
      if (typeof bridge.clearProjectCaptureDisabled !== 'function') {
        return { ok: false, message: '当前 OpenViking 插件版本不支持项目级开关' };
      }
      const target = typeof bridge.resolveProjectPolicyTarget === 'function'
        ? await bridge.resolveProjectPolicyTarget(dir)
        : null;
      const saved = target?.key ? store.getDisabledProject?.(target.key) : null;
      const res = await bridge.clearProjectCaptureDisabled(dir, saved || target);
      if (!res?.ok) {
        const msg = res?.error || '恢复项目配置失败';
        setNotice(sessionId, `恢复项目自动抽取失败：${msg}`, 'error');
        return { ok: false, message: msg };
      }
      if (target?.key) store.setDisabledProject?.(target.key, null);
      if (store.isEnabled(sessionId)) {
        store.setEnabled(sessionId, null);
        await setMarkDedup(sessionId, null);
      }
      statsCache.delete(sessionId);
      setNotice(sessionId, '已恢复项目默认自动抽取（重启 OpenCode / 重载项目后生效）', 'info');
      log('project_capture_restored', { sessionId, directory: dir, kind: res.target?.kind });
      return { ok: true };
    });
  }

  async function commitNow(sessionId, directory) {
    return runExclusive(sessionId, async () => {
      const dir = resolveDirectory(sessionId, directory);
      const cfg = bridge.loadSessionConfig(dir);
      const policy = await resolveCapturePolicy(sessionId, dir, cfg);
      const syncFirst = policy.mode !== 'native-auto';
      return commitSessionInternal(sessionId, dir, { syncFirst, reason: 'manual-commit' });
    });
  }

  async function getStatus({ sessionId, directory }) {
    if (!usable) {
      return buildStatusView({ sessionId, dependencyError, selfCheck });
    }
    if (!sessionId) {
      return buildStatusView({ sessionId: null });
    }
    const dir = resolveDirectory(sessionId, directory);
    const cfg = bridge.loadSessionConfig(dir);
    const policy = await resolveCapturePolicy(sessionId, dir, cfg);
    const mode = policy.mode;
    const statsEntry = await getStats(cfg, dir, sessionId, { force: false });
    const projectOverride = await resolveProjectOverride(dir, cfg, policy);

    let unsentCount = 0;
    if (mode !== 'native-auto') {
      unsentCount = await countUnsentFromDb(sessionId, cfg);
    }

    if (mode === 'opt-in-on') {
      // Keep sidebar mark fresh without spamming identical calls.
      refreshMark(sessionId, dir).catch(() => {});
    }

    return buildStatusView({
      sessionId,
      mode,
      busy: busySessions.has(sessionId),
      thresholdTokens: cfg.commitTokenThreshold,
      idleSeconds: cfg.commitIdleSeconds,
      ovStats: statsEntry.stats,
      ovError: statsEntry.ok ? null : statsEntry.error,
      notice: getNotice(sessionId),
      unsentCount,
      projectOverride,
      sessionPaused: policy.sessionPaused,
    });
  }

  async function handleAction({ sessionId, directory, id, value }) {
    if (!usable) {
      return { ok: false, message: `依赖自检未通过：${compactDisplayPaths(dependencyError)}` };
    }
    if (!sessionId) {
      return { ok: false, message: '请先选择或创建会话。' };
    }
    if (id === 'toggle-capture') {
      const dir = resolveDirectory(sessionId, directory);
      const cfg = bridge.loadSessionConfig(dir);
      const policy = await resolveCapturePolicy(sessionId, dir, cfg);
      if (value === 'off') {
        if (policy.mode === 'native-auto') return disableProjectCapture(sessionId, dir);
        return pauseSession(sessionId, dir);
      }
      if (value === 'on') return enableSession(sessionId, dir);
      if (policy.mode === 'opt-in-on' || policy.mode === 'ext-auto-on') return pauseSession(sessionId, dir);
      if (policy.mode === 'native-auto') return disableProjectCapture(sessionId, dir);
      return enableSession(sessionId, dir);
    }
    if (id === 'restore-project-auto') {
      return restoreProjectCapture(sessionId, directory);
    }
    if (id === 'commit-now') {
      return commitNow(sessionId, directory);
    }
    return { ok: false, message: `未知操作：${id}` };
  }

  async function handleSessionEvent(request) {
    if (!usable) {
      return { ok: true };
    }
    const { event } = request;
    const sessionId = event.session.id;
    const directory = event.project.directory || '';

    // Skip subagent events so we don't mix child transcripts into the parent cursor.
    if (event.session.parentId) return { ok: true };

    if (event.type === 'session-deleted') {
      if (store.isEnabled(sessionId) || store.isPaused?.(sessionId)) {
        await runExclusive(sessionId, async () => {
          store.setEnabled(sessionId, null);
          store.setPaused?.(sessionId, null);
          statsCache.delete(sessionId);
          notices.delete(sessionId);
          await setMarkDedup(sessionId, null, { force: true });
          lastSentMarks.delete(sessionId);
        });
      }
      return { ok: true };
    }

    const dir = resolveDirectory(sessionId, directory);
    const cfg = bridge.loadSessionConfig(dir);
    const policy = await resolveCapturePolicy(sessionId, dir, cfg);
    if (!policy.shouldSync) {
      return { ok: true };
    }

    if (event.type === 'turn-finished' || event.type === 'turn-failed') {
      await runExclusive(sessionId, async () => {
        await syncSessionInternal(sessionId, dir, { applyPolicy: true, reason: event.type });
        if (store.isEnabled(sessionId)) {
          await refreshMark(sessionId, dir);
        }
      });
      return { ok: true };
    }

    if (event.type === 'session-archived') {
      await runExclusive(sessionId, async () => {
        await commitSessionInternal(sessionId, dir, { syncFirst: true, reason: 'session-archived' });
      });
      return { ok: true };
    }

    return { ok: true };
  }

  return {
    getStatus,
    handleAction,
    handleSessionEvent,
    restoreMarks,
    enableSession,
    pauseSession,
    disableProjectCapture,
    restoreProjectCapture,
    commitNow,
  };
}
