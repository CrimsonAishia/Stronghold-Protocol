// Social service coordinating account changes, friends polling, and lifecycle.
//
// Follows Stronghold Protocol rules:
// - Single in-flight request guard to avoid pileup on slow host responses.
// - 5s polling when friends drawer is open, pauses when drawer is closed or page is hidden.
// - With the drawer closed, poll only the host profile while visible to notice login/logout.
// - Invalidates older requests on account change.
// - Distinguishes empty array (clear list) from errors (preserve stale list + mark isStale).

import { socialStore } from './store.js';
import { normalizeFriendsList } from './friendModel.js';

let activeSocialService = null;

export function getSocialService() {
  return activeSocialService;
}

export function createSocialService({
  bridge,
  store = socialStore,
  pollIntervalMs = 5000,
  doc = typeof document !== 'undefined' ? document : null,
  setTimeoutFn = typeof setTimeout !== 'undefined' ? setTimeout : null,
  clearTimeoutFn = typeof clearTimeout !== 'undefined' ? clearTimeout : null,
} = {}) {
  let disposed = false;
  let inFlight = false;
  let selfRequest = null;
  let pollTimer = null;
  let currentUid = null;
  let cachedTicket = null;
  let cachedTicketUid = null;
  let ticketRequest = null;

  function stopPolling() {
    if (pollTimer) {
      clearTimeoutFn(pollTimer);
      pollTimer = null;
    }
  }

  function scheduleNextPoll() {
    stopPolling();
    if (disposed) return;
    const s = store.get();
    if (!s.drawerOpen && !s.hostAvailable) return;
    if (doc && doc.visibilityState === 'hidden') return;

    pollTimer = setTimeoutFn(() => {
      const refresh = store.get().drawerOpen ? refreshFriends({ background: true }) : refreshSelf();
      void refresh.then(() => {
        scheduleNextPoll();
      });
    }, pollIntervalMs);
  }

  async function checkAccountChange(newProfile) {
    const prevUid = currentUid;
    const isLoggedOut = newProfile?.isLoggedIn === false;
    const newUid = isLoggedOut ? null : (newProfile?.uid || newProfile?.businessUserId || null);

    if (prevUid !== null && newUid !== prevUid) {
      // Account changed or logged out: bump bridge generation and clear friends + pending invites
      bridge.bumpGeneration?.();
      currentUid = newUid;
      cachedTicket = null;
      cachedTicketUid = null;
      ticketRequest = null;
      store.set({
        selfProfile: newProfile,
        profileChecked: true,
        friends: [],
        error: null,
        isStale: false,
        lastUpdated: null,
        roomShareEnabled: false,
        pendingInvites: [],
        inviteBusyByAccount: {},
        inviteStatusByAccount: {},
      });
      return true;
    }

    currentUid = newUid;
    store.set({ selfProfile: newProfile || null, profileChecked: true });
    return false;
  }

  function refreshSelf() {
    if (!selfRequest) selfRequest = readSelf().finally(() => { selfRequest = null; });
    return selfRequest;
  }

  async function readSelf() {
    if (disposed || !bridge) return null;
    try {
      const res = await bridge.getSelfProfile();
      if (disposed) return null;
      if (res.ok && res.data) {
        await checkAccountChange(res.data);
        return res.data;
      }
    } catch (err) {
      console.warn('[social] refreshSelf failed', err);
    } finally {
      if (!disposed) store.set({ profileChecked: true });
    }
    return null;
  }

  async function refreshFriends({ background = false } = {}) {
    if (disposed || !bridge || inFlight) return;
    inFlight = true;
    if (!background) {
      store.set({ loading: true, error: null });
    }

    try {
      // Re-verify self profile before fetching friends
      await refreshSelf();
      const selfProfile = store.get().selfProfile;

      const res = await bridge.getFriends();
      if (disposed) return;

      if (res.ok) {
        const rawList = res.data || [];
        const normalized = normalizeFriendsList(rawList, selfProfile);
        store.set({
          friends: normalized,
          loading: false,
          error: null,
          isStale: false,
          lastUpdated: Date.now(),
        });
      } else {
        // Failed: preserve existing friends, mark as stale
        store.set((prev) => ({
          loading: false,
          error: res.message || res.error || 'Failed to fetch friends',
          isStale: prev.friends.length > 0,
        }));
      }
    } catch (err) {
      if (disposed) return;
      store.set((prev) => ({
        loading: false,
        error: err?.message || String(err),
        isStale: prev.friends.length > 0,
      }));
    } finally {
      inFlight = false;
    }
  }

  function openDrawer() {
    store.set({ drawerOpen: true });
    void refreshFriends();
    scheduleNextPoll();
  }

  function closeDrawer() {
    store.set({ drawerOpen: false });
    scheduleNextPoll();
  }

  function toggleDrawer() {
    if (store.get().drawerOpen) closeDrawer();
    else openDrawer();
  }

  function setFilter(filter) {
    store.set({ filter });
  }

  function setSearchQuery(searchQuery) {
    store.set({ searchQuery });
  }

  // Handle visibility changes
  const onVisibilityChange = () => {
    if (!doc) return;
    if (doc.visibilityState === 'visible') {
      if (store.get().drawerOpen) {
        void refreshFriends();
      } else void refreshSelf();
      scheduleNextPoll();
    } else {
      stopPolling();
    }
  };

  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('visibilitychange', onVisibilityChange);
  }

  function syncHostCapabilities() {
    if (disposed) return;
    const available = bridge.isHostAvailable();
    const extCaps = typeof bridge.getExtendedCapabilities === 'function'
      ? bridge.getExtendedCapabilities()
      : { authTicket: false, invites: false };
    store.set({
      hostAvailable: available,
      capabilities: bridge.getCapabilities(),
      extendedCapabilities: {
        authTicket: extCaps.authTicket === true,
        invites: extCaps.invites === true,
      },
    });
    if (available) {
      void refreshSelf();
      if (extCaps.invites) void syncPendingInvites();
    } else store.set({ selfProfile: null, profileChecked: true });
    scheduleNextPoll();
  }

  function normalizeInvite(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const inviteId = typeof raw.inviteId === 'string' && raw.inviteId ? raw.inviteId : null;
    if (!inviteId) return null;
    const targetAccountId = raw.targetAccountId != null ? String(raw.targetAccountId) : null;
    // Ignore invites targeting another logged-in account
    if (currentUid && targetAccountId && targetAccountId !== currentUid) return null;
    return {
      inviteId,
      serverId: typeof raw.serverId === 'string' ? raw.serverId : null,
      origin: typeof raw.origin === 'string' ? raw.origin : null,
      roomInstanceId: typeof raw.roomInstanceId === 'string' ? raw.roomInstanceId : null,
      roomCode: typeof raw.roomCode === 'string' ? raw.roomCode : '',
      hostPlayerId: typeof raw.hostPlayerId === 'string' ? raw.hostPlayerId : null,
      hostAccountId: raw.hostAccountId != null ? String(raw.hostAccountId) : null,
      hostName: typeof raw.hostName === 'string' ? raw.hostName : '',
      hostAvatar: typeof raw.hostAvatar === 'string' ? raw.hostAvatar : null,
      targetAccountId,
      version: typeof raw.version === 'string' ? raw.version : null,
      difficulty: typeof raw.difficulty === 'string' ? raw.difficulty : null,
      modeId: typeof raw.modeId === 'string' ? raw.modeId : null,
      test: raw.test === true,
      occupiedSeats: Number.isInteger(raw.occupiedSeats) ? raw.occupiedSeats : null,
      maxSeats: Number.isInteger(raw.maxSeats) ? raw.maxSeats : 4,
      status: typeof raw.status === 'string' ? raw.status : 'pending',
      reason: typeof raw.reason === 'string' ? raw.reason : null,
      createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now(),
      expiresAt: Number.isFinite(raw.expiresAt) ? raw.expiresAt : (Date.now() + 120_000),
    };
  }

  function upsertInvite(raw) {
    const inv = normalizeInvite(raw);
    if (!inv) return null;
    store.set((prev) => {
      const list = Array.isArray(prev.pendingInvites) ? prev.pendingInvites : [];
      const idx = list.findIndex((x) => x.inviteId === inv.inviteId);
      if (inv.status !== 'pending') {
        if (idx < 0) return {};
        return { pendingInvites: list.filter((x) => x.inviteId !== inv.inviteId) };
      }
      if (idx >= 0) {
        const next = list.slice();
        next[idx] = { ...list[idx], ...inv };
        return { pendingInvites: next };
      }
      return { pendingInvites: [...list, inv] };
    });
    return inv;
  }

  function removeInvite(inviteId) {
    store.set((prev) => ({
      pendingInvites: (prev.pendingInvites || []).filter((x) => x.inviteId !== inviteId),
    }));
  }

  async function syncPendingInvites() {
    if (disposed || !bridge || typeof bridge.getPendingInvites !== 'function') return [];
    const res = await bridge.getPendingInvites();
    if (disposed || !res?.ok || !Array.isArray(res.data)) return [];
    for (const raw of res.data) upsertInvite(raw);
    return store.get().pendingInvites || [];
  }

  async function getAuthTicket() {
    if (disposed || !bridge || typeof bridge.getGameAuthTicket !== 'function') return null;
    if (!currentUid) return null;
    if (cachedTicket && cachedTicketUid === currentUid) return cachedTicket;
    if (!ticketRequest) {
      const uid = currentUid;
      ticketRequest = bridge.getGameAuthTicket().then((res) => {
        if (res?.ok && res.data?.ticket && currentUid === uid) {
          cachedTicket = res.data.ticket;
          cachedTicketUid = uid;
          return cachedTicket;
        }
        return null;
      }).catch(() => null).finally(() => { ticketRequest = null; });
    }
    return ticketRequest;
  }

  // Subscribe to late host ready events & host invite events
  const unsubHostReady = typeof bridge.onHostReady === 'function'
    ? bridge.onHostReady(() => syncHostCapabilities())
    : () => {};
  const unsubInviteReceived = typeof bridge.onInviteReceived === 'function'
    ? bridge.onInviteReceived((payload) => { upsertInvite(payload); })
    : () => {};

  // Initial check
  void (async () => {
    await bridge.waitForReady();
    syncHostCapabilities();
  })();

  function dispose() {
    disposed = true;
    if (activeSocialService === svc) activeSocialService = null;
    stopPolling();
    unsubHostReady();
    unsubInviteReceived();
    if (doc && typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('visibilitychange', onVisibilityChange);
    }
  }

  const svc = {
    refreshSelf,
    refreshFriends,
    getAuthTicket,
    syncPendingInvites,
    upsertInvite,
    removeInvite,
    openDrawer,
    closeDrawer,
    toggleDrawer,
    setFilter,
    setSearchQuery,
    dispose,
  };
  activeSocialService = svc;
  return svc;
}
