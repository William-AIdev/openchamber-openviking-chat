export function formatTokens(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(num >= 10_000 ? 0 : 1).replace(/\.0$/, '')}k`;
  return String(Math.round(num));
}

export function formatIdle(seconds) {
  const sec = Number(seconds);
  if (!Number.isFinite(sec) || sec <= 0) return '关闭';
  if (sec % 3600 === 0) return `${sec / 3600}h`;
  if (sec >= 60) return `${Math.round(sec / 60)}m`;
  return `${Math.round(sec)}s`;
}

function clampPct(pending, threshold) {
  if (!Number.isFinite(pending) || pending <= 0) return 0;
  if (!Number.isFinite(threshold) || threshold <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((pending / threshold) * 100)));
}

function trimMax(text, max) {
  const str = String(text ?? '').trim();
  return str.length <= max ? str : `${str.slice(0, Math.max(1, max - 1))}…`;
}

export function buildStatusView(snapshot) {
  const {
    sessionId,
    mode,
    busy,
    thresholdTokens,
    idleSeconds,
    ovStats,
    ovError,
    dependencyError,
    notice,
    pendingLabel,
    unsentCount,
  } = snapshot;

  if (dependencyError) {
    return {
      summary: '依赖异常',
      rows: [
        {
          kind: 'line',
          id: 'capture-state',
          label: '状态',
          dot: 'error',
          badge: { label: '自检失败', tone: 'error' },
        },
        {
          kind: 'note',
          id: 'dependency-error',
          text: trimMax(`启动自检未通过（可能是上游升级改动了内部结构）：${dependencyError}`, 300),
          tone: 'error',
        },
      ],
    };
  }

  if (!sessionId) {
    return {
      summary: '新会话',
      rows: [
        {
          kind: 'note',
          id: 'draft-note',
          text: '发送首条消息后，可在这里按会话开启 OpenViking 自动抽取。',
          tone: 'muted',
        },
      ],
    };
  }

  const effectiveThreshold = Number(ovStats?.auto_commit_policy?.pending_token_threshold) || Number(thresholdTokens) || 100_000;
  const effectiveIdle = ovStats?.auto_commit_policy?.idle_timeout_seconds ?? Number(idleSeconds) ?? 1800;
  const pendingTokens = Number(ovStats?.pending_tokens) || 0;
  const commitCount = Number(ovStats?.commit_count) || 0;
  const memoriesTotal = Number(ovStats?.memories_extracted?.total) || 0;
  const pct = clampPct(pendingTokens, effectiveThreshold);
  const progressValue = `${formatTokens(pendingTokens)} / ${formatTokens(effectiveThreshold)}`;

  const rows = [];

  if (mode === 'opt-in-off') {
    const hasExtracted = commitCount > 0 || memoriesTotal > 0;
    const summary = hasExtracted
      ? trimMax(`已暂停 · ${commitCount}次`, 60)
      : '未开启';

    rows.push({
      kind: 'line',
      id: 'capture-state',
      label: '自动抽取',
      dot: 'muted',
      badge: { label: '已关闭', tone: 'muted' },
      actions: [
        {
          kind: 'switch',
          id: 'toggle-capture',
          label: '开启自动抽取',
          checked: false,
          disabled: Boolean(busy),
        },
      ],
    });

    rows.push({
      kind: 'line',
      id: 'policy-info',
      label: '阈值',
      value: trimMax(`${formatTokens(effectiveThreshold)} · 闲置${formatIdle(effectiveIdle)}`, 80),
      tooltip: '开启后会补传本会话全部历史；达到 token 阈值、闲置超时或归档时自动抽取新内容。',
    });

    if (hasExtracted || pendingTokens > 0) {
      rows.push({
        kind: 'line',
        id: 'session-stats',
        label: '累计',
        value: trimMax(`待抽 ${formatTokens(pendingTokens)} · 已抽 ${commitCount} 次 / ${memoriesTotal} 条`, 80),
      });
    }

    rows.push({
      kind: 'line',
      id: 'manual-action',
      label: '单次操作',
      value: pendingLabel ? trimMax(pendingLabel, 80) : (unsentCount > 0 ? `未同步 ${unsentCount} 条` : '已同步'),
      actions: [
        {
          kind: 'button',
          id: 'commit-now',
          label: busy ? '处理中…' : '立即抽取',
          variant: 'outline',
          disabled: Boolean(busy),
        },
      ],
    });

    if (notice) {
      rows.push({
        kind: 'note',
        id: 'status-notice',
        text: trimMax(notice.text, 300),
        tone: notice.tone || 'info',
      });
    } else if (ovError) {
      rows.push({
        kind: 'note',
        id: 'ov-error',
        text: trimMax(`OpenViking 暂不可达：${ovError}`, 300),
        tone: 'warning',
      });
    } else {
      rows.push({
        kind: 'note',
        id: 'off-hint',
        text: '关闭期间不上传消息，召回照常；开启后会从第 1 轮补传全部历史。',
        tone: 'muted',
      });
    }

    return { summary, rows };
  }

  if (mode === 'opt-in-on') {
    const summary = ovError
      ? '已开启 · 离线'
      : trimMax(`已开启 · ${formatTokens(pendingTokens)}/${formatTokens(effectiveThreshold)}`, 60);

    rows.push({
      kind: 'line',
      id: 'capture-state',
      label: '自动抽取',
      dot: ovError ? 'warning' : 'success',
      badge: { label: '已开启', tone: ovError ? 'warning' : 'success' },
      actions: [
        {
          kind: 'switch',
          id: 'toggle-capture',
          label: '暂停自动抽取',
          checked: true,
          disabled: Boolean(busy),
        },
      ],
    });

    rows.push({
      kind: 'line',
      id: 'pending-progress',
      label: '待抽进度',
      content: {
        kind: 'bar',
        value: pct,
        tone: pct >= 80 ? 'warning' : 'accent',
      },
      value: trimMax(progressValue, 80),
      tooltip: `达到 ${formatTokens(effectiveThreshold)} token 或闲置 ${formatIdle(effectiveIdle)} 时自动触发抽取。`,
    });

    rows.push({
      kind: 'line',
      id: 'session-stats',
      label: '累计',
      value: ovError
        ? '服务不可达'
        : trimMax(`已抽 ${commitCount} 次 · ${memoriesTotal} 条记忆`, 80),
      valueTone: ovError ? 'warning' : 'default',
    });

    rows.push({
      kind: 'line',
      id: 'manual-action',
      label: '操作',
      value: unsentCount > 0 ? `待同步 ${unsentCount} 条` : `闲置 ${formatIdle(effectiveIdle)} 自动抽`,
      actions: [
        {
          kind: 'button',
          id: 'commit-now',
          label: busy ? '处理中…' : '立即抽取',
          variant: 'outline',
          disabled: Boolean(busy),
        },
      ],
    });

    if (notice) {
      rows.push({
        kind: 'note',
        id: 'status-notice',
        text: trimMax(notice.text, 300),
        tone: notice.tone || 'info',
      });
    } else if (ovError) {
      rows.push({
        kind: 'note',
        id: 'ov-error',
        text: trimMax(`OpenViking 暂不可达：${ovError}（消息会先入本地离线队列）`, 300),
        tone: 'warning',
      });
    }

    return { summary, rows };
  }

  // native-auto (project directory managed by the official OpenViking plugin)
  const summary = ovError
    ? '插件托管'
    : trimMax(`自动 · ${formatTokens(pendingTokens)}/${formatTokens(effectiveThreshold)}`, 60);

  rows.push({
    kind: 'line',
    id: 'capture-state',
    label: '模式',
    dot: 'info',
    badge: { label: '插件托管', tone: 'info' },
    tooltip: '该目录默认开启自动抽取，由 OpenViking 官方插件负责同步。',
  });

  rows.push({
    kind: 'line',
    id: 'pending-progress',
    label: '待抽进度',
    content: {
      kind: 'bar',
      value: pct,
      tone: pct >= 80 ? 'warning' : 'accent',
    },
    value: trimMax(progressValue, 80),
  });

  rows.push({
    kind: 'line',
    id: 'session-stats',
    label: '累计',
    value: ovError
      ? '服务不可达'
      : trimMax(`已抽 ${commitCount} 次 · ${memoriesTotal} 条记忆`, 80),
    valueTone: ovError ? 'warning' : 'default',
  });

  rows.push({
    kind: 'line',
    id: 'manual-action',
    label: '操作',
    actions: [
      {
        kind: 'button',
        id: 'commit-now',
        label: busy ? '处理中…' : '立即抽取',
        variant: 'outline',
        disabled: Boolean(busy),
      },
    ],
  });

  if (notice) {
    rows.push({
      kind: 'note',
      id: 'status-notice',
      text: trimMax(notice.text, 300),
      tone: notice.tone || 'info',
    });
  } else if (ovError) {
    rows.push({
      kind: 'note',
      id: 'ov-error',
      text: trimMax(`OpenViking 暂不可达：${ovError}`, 300),
      tone: 'warning',
    });
  }

  return { summary, rows };
}

export function buildSidebarMark({ thresholdTokens, ovStats, ovError }) {
  const effectiveThreshold = Number(ovStats?.auto_commit_policy?.pending_token_threshold) || Number(thresholdTokens) || 100_000;
  const pendingTokens = Number(ovStats?.pending_tokens) || 0;
  const commitCount = Number(ovStats?.commit_count) || 0;
  if (ovError) {
    return {
      icon: 'database-2',
      tone: 'warning',
      text: '已开启自动抽取（服务暂不可达）',
    };
  }
  return {
    icon: 'database-2',
    tone: commitCount > 0 ? 'success' : 'info',
    text: `已开启自动抽取 · 待抽 ${formatTokens(pendingTokens)}/${formatTokens(effectiveThreshold)}`,
  };
}
