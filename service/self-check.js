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
        pluginRoot: ovCheck?.pluginRoot || '',
        issues: ovIssues,
      },
      opencodeDb: {
        ok: Boolean(dbCheck?.ok),
        dbPath: dbCheck?.dbPath || '',
        issues: dbIssues,
      },
    },
  };
}
