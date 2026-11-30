// server/platformClient.js — trusted platform verification & invite delivery adapter (ALLIANCE-LOBBY-PLAN §5).
//
// When SP_PLATFORM_URL is configured (or an injected adapter is passed in tests), the game server verifies
// BakaBox auth tickets, checks friendship before sending/accepting directed invites, and delivers host notifications.
// Never falls back to trusting client-reported UIDs or client friend lists.

/**
 * @typedef {{
 *   isConfigured: () => { auth: boolean, friends: boolean, invites: boolean },
 *   verifyAuthTicket: (ticket: string) => Promise<{ ok: true, accountId: string, username?: string, avatarUrl?: string|null } | { ok: false, error: string }>,
 *   verifyFriendship: (fromAccountId: string, toAccountId: string) => Promise<{ ok: true, areFriends: boolean } | { ok: false, error: string }>,
 *   deliverInvite: (invite: object) => Promise<{ ok: true } | { ok: false, error: string }>,
 * }} PlatformAdapter
 */

/**
 * Create a platform adapter. If `baseUrl` is empty and no custom handlers are given, all verification/delivery calls
 * fail closed with `platform_unavailable` so unconfigured servers never forge platform identity.
 * @param {{ baseUrl?: string, secret?: string, timeoutMs?: number, fetchFn?: typeof fetch }} [opts]
 * @returns {PlatformAdapter}
 */
export function createPlatformClient(opts = {}) {
  const baseUrl = String(opts.baseUrl ?? (typeof process !== 'undefined' ? process.env.SP_PLATFORM_URL || '' : '')).trim().replace(/\/+$/, '');
  const secret = String(opts.secret ?? (typeof process !== 'undefined' ? process.env.SP_PLATFORM_SECRET || '' : '')).trim();
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 4000;
  const fetchFn = opts.fetchFn || (typeof globalThis.fetch === 'function' ? globalThis.fetch : null);
  const configured = !!(baseUrl && fetchFn);

  async function postJson(endpoint, body) {
    if (!configured) return { ok: false, error: 'platform_unavailable' };
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    timer?.unref?.();
    try {
      const headers = { 'content-type': 'application/json' };
      if (secret) headers['x-platform-secret'] = secret;
      const res = await fetchFn(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: ctrl?.signal,
      });
      if (!res.ok) return { ok: false, error: `http_${res.status}` };
      const json = await res.json();
      if (!json || typeof json !== 'object') return { ok: false, error: 'invalid_response' };
      return json;
    } catch (err) {
      return { ok: false, error: err?.name === 'AbortError' ? 'timeout' : 'network_error' };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return {
    isConfigured() {
      return { auth: configured, friends: configured, invites: configured };
    },
    async verifyAuthTicket(ticket) {
      if (!configured) return { ok: false, error: 'platform_unavailable' };
      if (typeof ticket !== 'string' || !ticket.trim()) return { ok: false, error: 'bad_ticket' };
      const res = await postJson('/arcade/auth/verify-ticket', { ticket: ticket.trim() });
      if (res.ok === true && typeof res.accountId === 'string' && res.accountId.trim()) {
        return {
          ok: true,
          accountId: res.accountId.trim(),
          username: typeof res.username === 'string' ? res.username.trim() : undefined,
          avatarUrl: typeof res.avatarUrl === 'string' ? res.avatarUrl : null,
        };
      }
      return { ok: false, error: typeof res.error === 'string' ? res.error : 'invalid_ticket' };
    },
    async verifyFriendship(fromAccountId, toAccountId) {
      if (!configured) return { ok: false, error: 'platform_unavailable' };
      if (!fromAccountId || !toAccountId || fromAccountId === toAccountId) return { ok: false, error: 'bad_target' };
      const res = await postJson('/arcade/friends/verify', { fromAccountId, toAccountId });
      if (res.ok === true) return { ok: true, areFriends: res.areFriends === true };
      return { ok: false, error: typeof res.error === 'string' ? res.error : 'verify_failed' };
    },
    async deliverInvite(invite) {
      if (!configured) return { ok: false, error: 'platform_unavailable' };
      const res = await postJson('/arcade/invites/deliver', { invite });
      if (res.ok === true) return { ok: true };
      return { ok: false, error: typeof res.error === 'string' ? res.error : 'delivery_failed' };
    },
  };
}
