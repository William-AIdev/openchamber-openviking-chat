const SERVICE_HOST_PATH = '/service/call';
const SERVICE_HOST_TIMEOUT_MS = 10_000;

export function createHostClient({ env = process.env, fetchImpl = fetch } = {}) {
  const base = env.OPENCHAMBER_HOST_CALLBACK_URL || '';
  const token = env.OPENCHAMBER_SERVICE_TOKEN || '';
  const available = Boolean(base && token);

  async function call(method, input) {
    if (!available) return { ok: false, code: 'HOST_UNAVAILABLE' };
    try {
      const response = await fetchImpl(`${base.replace(/\/+$/, '')}${SERVICE_HOST_PATH}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ method, input }),
        signal: AbortSignal.timeout(SERVICE_HOST_TIMEOUT_MS),
      });
      const body = await response.json().catch(() => null);
      if (response.ok && body?.result !== undefined) {
        return { ok: true, result: body.result };
      }
      return {
        ok: false,
        status: response.status,
        code: body?.error?.code || 'HOST_UNAVAILABLE',
        message: body?.error?.message || `HTTP ${response.status}`,
      };
    } catch (error) {
      return {
        ok: false,
        code: 'HOST_UNAVAILABLE',
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  return {
    available,
    setMark(target, mark) {
      return call('marks.set', { target, mark });
    },
  };
}
