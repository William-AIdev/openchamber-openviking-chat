export function buildSelfCheckReport({ ovCheck, dbCheck, checkedAt = Date.now() }) {
  const ovIssues = Array.isArray(ovCheck?.issues) ? ovCheck.issues : [];
  const dbIssues = Array.isArray(dbCheck?.issues) ? dbCheck.issues : [];
  const issues = [...ovIssues, ...dbIssues];
  return {
    ok: issues.length === 0,
    checkedAt,
    issues,
    checks: {
      openvikingPlugin: {
        ok: Boolean(ovCheck?.ok),
        code: ovCheck?.code || (ovCheck?.ok ? 'ok' : 'plugin_incompatible'),
        pluginRoot: ovCheck?.pluginRoot || '',
        issues: ovIssues,
      },
      opencodeDb: {
        ok: Boolean(dbCheck?.ok),
        code: dbCheck?.code || (dbCheck?.ok ? 'ok' : 'db_incompatible'),
        dbPath: dbCheck?.dbPath || '',
        issues: dbIssues,
      },
    },
  };
}
