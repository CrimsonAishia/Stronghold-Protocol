// test/ui/platform-runtime.test.js — public/js/integrations/platformRuntime.js lifecycle, invite, room-share, join, and presence tests.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore, initialState } from '../../public/js/store.js';
import { createPlatformIntegration } from '../../public/js/integrations/platformRuntime.js';

function makeStore({ me, session, ui, ...rest } = {}) {
  return createStore({
    ...initialState,
    me: { ...initialState.me, ...me },
    session: { ...initialState.session, ...session },
    ui: { ...initialState.ui, ...ui },
    ...rest,
  });
}

function makeNet(status = 'online') {
  const listeners = new Map();
  return {
    status,
    on(event, fn) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(fn);
      return () => set.delete(fn);
    },
    emit(event, payload) {
      const set = listeners.get(event);
      if (!set) return;
      for (const fn of [...set]) fn(payload);
    },
    listenerCount(event) {
      return listeners.get(event)?.size || 0;
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createHarness(t, opts = {}) {
  const net = makeNet(opts.netStatus ?? 'online');
  const store = makeStore(opts.storeState);
  let selfProfile = opts.selfProfile ?? { loggedIn: true };
  const socialStore = {
    get: () => ({ selfProfile }),
    setSelfProfile(next) {
      selfProfile = next;
    },
  };

  const toasts = [];
  const toastErrors = [];
  const roomShares = [];
  const joinCalls = [];
  const fallbackUpserts = [];
  const serviceUpserts = [];
  const canPlayOnlineCalls = [];
  let pendingJoinCalls = 0;
  let fallbackCloseDrawerCalls = 0;
  let serviceCloseDrawerCalls = 0;
  let capturedGetShareRoomCode = null;
  let capturedBridge = null;

  const counts = {
    bridgeCreates: 0,
    bridgeDisposes: 0,
    serviceCreates: 0,
    serviceDisposes: 0,
    sessionNameInstalls: 0,
    sessionNameDisposes: 0,
    presenceInstalls: 0,
    presenceDisposes: 0,
  };

  const fallbackService = {
    upsertInvite: (inv) => fallbackUpserts.push(inv),
    closeDrawer: () => { fallbackCloseDrawerCalls += 1; },
  };

  const runtime = createPlatformIntegration({
    net,
    store,
    socialStore,
    joinKnown: async (type, code) => {
      joinCalls.push({ type, code });
      if (opts.joinKnownImpl) return opts.joinKnownImpl(type, code);
      return undefined;
    },
    schedulePendingJoin: () => { pendingJoinCalls += 1; },
    toast: (msg, level) => toasts.push({ msg, level }),
    toastError: (err) => toastErrors.push(err),
    setRoomShare: (val) => roomShares.push(val),
    getSocialService: () => (opts.hasFallbackService === false ? null : fallbackService),
    createBakaboxBridge: () => {
      counts.bridgeCreates += 1;
      capturedBridge = {
        dispose: () => { counts.bridgeDisposes += 1; },
      };
      return capturedBridge;
    },
    createSocialService: ({ bridge }) => {
      assert.equal(bridge, capturedBridge);
      counts.serviceCreates += 1;
      return {
        upsertInvite: (inv) => serviceUpserts.push(inv),
        closeDrawer: () => { serviceCloseDrawerCalls += 1; },
        dispose: () => { counts.serviceDisposes += 1; },
      };
    },
    installSessionName: (args) => {
      assert.equal(args.net, net);
      assert.equal(args.store, store);
      assert.equal(args.socialStore, socialStore);
      counts.sessionNameInstalls += 1;
      return () => { counts.sessionNameDisposes += 1; };
    },
    canPlayOnline: (profile) => {
      canPlayOnlineCalls.push(profile);
      if (opts.canPlayOnline) return opts.canPlayOnline(profile);
      return Boolean(profile?.loggedIn);
    },
    installPresence: (args) => {
      assert.equal(args.bridge, capturedBridge);
      assert.equal(args.store, store);
      assert.equal(args.socialStore, socialStore);
      counts.presenceInstalls += 1;
      capturedGetShareRoomCode = args.getShareRoomCode;
      return {
        dispose: () => { counts.presenceDisposes += 1; },
      };
    },
    t: (key) => key,
    location: opts.location !== undefined ? opts.location : { origin: 'https://game.example' },
  });

  t.after(() => runtime.dispose());

  return {
    runtime,
    net,
    store,
    socialStore,
    counts,
    toasts,
    toastErrors,
    roomShares,
    joinCalls,
    fallbackUpserts,
    serviceUpserts,
    canPlayOnlineCalls,
    get pendingJoinCalls() { return pendingJoinCalls; },
    get fallbackCloseDrawerCalls() { return fallbackCloseDrawerCalls; },
    get serviceCloseDrawerCalls() { return serviceCloseDrawerCalls; },
    getShareRoomCode: () => capturedGetShareRoomCode?.(),
  };
}

test('createPlatformIntegration subscribes on construction without starting factories, and start() is idempotent', (t) => {
  const h = createHarness(t);

  assert.equal(h.net.listenerCount('room.inviteReceived'), 1);
  assert.equal(h.net.listenerCount('room.inviteUpdated'), 1);
  assert.equal(h.counts.bridgeCreates, 0);
  assert.equal(h.counts.serviceCreates, 0);
  assert.equal(h.counts.sessionNameInstalls, 0);
  assert.equal(h.counts.presenceInstalls, 0);

  h.runtime.start();
  h.runtime.start();

  assert.equal(h.counts.bridgeCreates, 1);
  assert.equal(h.counts.serviceCreates, 1);
  assert.equal(h.counts.sessionNameInstalls, 1);
  assert.equal(h.counts.presenceInstalls, 1);
});

test('inviteReceived/inviteUpdated upsert invites and toast only when current player is host of a declined invite', (t) => {
  const h = createHarness(t, { storeState: { me: { playerId: 'p1' } } });

  // Before start(), falls back to getSocialService()
  h.net.emit('room.inviteReceived', { invite: { id: 'inv-1', status: 'pending' } });
  h.net.emit('room.inviteReceived', {});
  assert.deepEqual(h.fallbackUpserts, [{ id: 'inv-1', status: 'pending' }]);
  assert.equal(h.serviceUpserts.length, 0);

  // After start(), uses created service
  h.runtime.start();
  h.net.emit('room.inviteUpdated', { invite: { id: 'inv-2', status: 'accepted', hostPlayerId: 'p1' } });
  h.net.emit('room.inviteUpdated', { invite: { id: 'inv-3', status: 'declined', hostPlayerId: 'p2' } });
  h.net.emit('room.inviteUpdated', { invite: { id: 'inv-4', status: 'declined', hostPlayerId: 'p1' } });
  h.net.emit('room.inviteUpdated', {});

  assert.deepEqual(h.serviceUpserts, [
    { id: 'inv-2', status: 'accepted', hostPlayerId: 'p1' },
    { id: 'inv-3', status: 'declined', hostPlayerId: 'p2' },
    { id: 'inv-4', status: 'declined', hostPlayerId: 'p1' },
  ]);
  assert.deepEqual(h.toasts, [
    { msg: '好友婉拒了你的同盟邀请', level: 'info' },
  ]);
});

test('store subscription resets room share on room leave or match start, ignoring normal room updates', (t) => {
  const h = createHarness(t);

  h.store.set({ room: { code: 'R1', inMatch: false, seats: 1 } });
  h.store.set({ room: { code: 'R1', inMatch: false, seats: 2 } });
  h.store.patch('ui', { restoring: true });
  assert.deepEqual(h.roomShares, []);

  h.store.set({ room: { code: 'R1', inMatch: true, seats: 2 } });
  h.store.set({ room: { code: 'R1', inMatch: true, round: 2 } });
  assert.deepEqual(h.roomShares, [false]);

  h.store.set({ room: null });
  assert.deepEqual(h.roomShares, [false, false]);
});

test('joinFriendRoom joins same-origin room and closes drawer; blocks cross-origin or already in another room', async (t) => {
  const h = createHarness(t, {
    storeState: { session: { entered: true } },
    netStatus: 'online',
    location: { origin: 'https://game.example' },
  });
  h.runtime.start();

  // Cross-origin room share
  await h.runtime.joinFriendRoom({ code: 'X1', origin: 'https://other.example' });
  assert.equal(h.joinCalls.length, 0);
  assert.equal(h.serviceCloseDrawerCalls, 0);
  assert.deepEqual(h.toasts, [
    { msg: '该好友所在的游戏服务器与当前不同，暂不支持跨服直接加入', level: 'warn' },
  ]);

  // Already in a different room
  h.store.set({ room: { code: 'CURR' } });
  await h.runtime.joinFriendRoom({ code: 'X2', origin: 'https://game.example' });
  assert.equal(h.joinCalls.length, 0);
  assert.equal(h.serviceCloseDrawerCalls, 0);
  assert.equal(h.toasts.length, 2);
  assert.deepEqual(h.toasts[1], {
    msg: '你已在其他同盟中，请先离开当前同盟',
    level: 'warn',
  });

  // Already in the same room -> silent no-op
  await h.runtime.joinFriendRoom('CURR');
  assert.equal(h.joinCalls.length, 0);
  assert.equal(h.serviceCloseDrawerCalls, 0);
  assert.equal(h.toasts.length, 2);

  // Empty / invalid room share -> no-op
  h.store.set({ room: null });
  await h.runtime.joinFriendRoom('');
  await h.runtime.joinFriendRoom({});
  assert.equal(h.joinCalls.length, 0);

  // Valid same-origin object and string room code
  await h.runtime.joinFriendRoom({ code: 'OK1', origin: 'https://game.example' });
  await h.runtime.joinFriendRoom('OK2');
  assert.deepEqual(h.joinCalls, [
    { type: 'room.join', code: 'OK1' },
    { type: 'room.join', code: 'OK2' },
  ]);
  assert.equal(h.serviceCloseDrawerCalls, 2);
  assert.equal(h.toastErrors.length, 0);
});

test('joinFriendRoom writes ui.pendingJoin, schedules pending join, and closes drawer when not entered or offline', async (t) => {
  const h = createHarness(t, {
    storeState: { session: { entered: false } },
    netStatus: 'online',
  });
  h.runtime.start();

  await h.runtime.joinFriendRoom({ code: 'PEND1', origin: 'https://game.example' });
  assert.equal(h.store.get().ui.pendingJoin, 'PEND1');
  assert.equal(h.pendingJoinCalls, 1);
  assert.equal(h.serviceCloseDrawerCalls, 1);
  assert.equal(h.joinCalls.length, 0);

  h.store.patch('session', { entered: true });
  h.net.status = 'connecting';
  await h.runtime.joinFriendRoom('PEND2');
  assert.equal(h.store.get().ui.pendingJoin, 'PEND2');
  assert.equal(h.pendingJoinCalls, 2);
  assert.equal(h.serviceCloseDrawerCalls, 2);
  assert.equal(h.joinCalls.length, 0);
});

test('joinFriendRoom calls toastError and does not close drawer when joinKnown fails', async (t) => {
  const err = new Error('join failed');
  const h = createHarness(t, {
    storeState: { session: { entered: true } },
    netStatus: 'online',
    joinKnownImpl: async () => { throw err; },
  });
  h.runtime.start();

  await h.runtime.joinFriendRoom('FAIL1');
  assert.deepEqual(h.joinCalls, [{ type: 'room.join', code: 'FAIL1' }]);
  assert.deepEqual(h.toastErrors, [err]);
  assert.equal(h.serviceCloseDrawerCalls, 0);
});

test('presence getShareRoomCode returns room code only when logged in, public coop, and not inMatch', (t) => {
  const h = createHarness(t, { selfProfile: { loggedIn: false } });
  h.runtime.start();

  assert.equal(h.getShareRoomCode(), null);

  h.store.set({ room: { code: 'C1', mode: 'coop', public: true, inMatch: false } });
  assert.equal(h.getShareRoomCode(), null);
  assert.deepEqual(h.canPlayOnlineCalls, [{ loggedIn: false }]);

  h.socialStore.setSelfProfile({ loggedIn: true });
  assert.equal(h.getShareRoomCode(), 'C1');

  h.store.set({ room: { code: 'C1', mode: 'solo', public: true, inMatch: false } });
  assert.equal(h.getShareRoomCode(), null);

  h.store.set({ room: { code: 'C1', mode: 'coop', public: false, inMatch: false } });
  assert.equal(h.getShareRoomCode(), null);

  h.store.set({ room: { code: 'C1', mode: 'coop', public: true, inMatch: true } });
  assert.equal(h.getShareRoomCode(), null);

  h.store.set({ room: { code: '', mode: 'coop', public: true, inMatch: false } });
  assert.equal(h.getShareRoomCode(), null);
});

test('dispose is idempotent, disposes resources once, removes subscriptions, and blocks subsequent side effects', async (t) => {
  const h = createHarness(t, {
    storeState: { me: { playerId: 'p1' }, session: { entered: true } },
    netStatus: 'online',
  });
  h.runtime.start();

  h.runtime.dispose();
  h.runtime.dispose();

  assert.equal(h.counts.bridgeDisposes, 1);
  assert.equal(h.counts.serviceDisposes, 1);
  assert.equal(h.counts.sessionNameDisposes, 1);
  assert.equal(h.counts.presenceDisposes, 1);
  assert.equal(h.net.listenerCount('room.inviteReceived'), 0);
  assert.equal(h.net.listenerCount('room.inviteUpdated'), 0);

  // Subsequent events, store changes, joinFriendRoom, start, and presence callback have no effect
  h.net.emit('room.inviteReceived', { invite: { id: 'inv-after' } });
  h.net.emit('room.inviteUpdated', { invite: { id: 'inv-after-2', status: 'declined', hostPlayerId: 'p1' } });
  assert.equal(h.serviceUpserts.length, 0);
  assert.equal(h.fallbackUpserts.length, 0);
  assert.equal(h.toasts.length, 0);

  h.store.set({ room: { code: 'R1', mode: 'coop', public: true, inMatch: false } });
  assert.equal(h.getShareRoomCode(), null);
  h.store.set({ room: null });
  assert.deepEqual(h.roomShares, []);

  await h.runtime.joinFriendRoom('AFTER1');
  assert.equal(h.joinCalls.length, 0);
  assert.equal(h.serviceCloseDrawerCalls, 0);
  assert.equal(h.pendingJoinCalls, 0);

  h.runtime.start();
  assert.equal(h.counts.bridgeCreates, 1);
  assert.equal(h.counts.serviceCreates, 1);
  assert.equal(h.counts.sessionNameInstalls, 1);
  assert.equal(h.counts.presenceInstalls, 1);

  // Disposing before start() is also safe and prevents later start()
  const pre = createHarness(t);
  pre.runtime.dispose();
  pre.runtime.dispose();
  pre.runtime.start();
  assert.equal(pre.counts.bridgeCreates, 0);
  assert.equal(pre.counts.bridgeDisposes, 0);
});

test('dispose while async joinKnown is pending prevents closeDrawer on resolve and toastError on reject', async (t) => {
  const dResolve = deferred();
  const h1 = createHarness(t, {
    storeState: { session: { entered: true } },
    netStatus: 'online',
    joinKnownImpl: () => dResolve.promise,
  });
  h1.runtime.start();

  const p1 = h1.runtime.joinFriendRoom('ASYNC1');
  assert.deepEqual(h1.joinCalls, [{ type: 'room.join', code: 'ASYNC1' }]);
  h1.runtime.dispose();
  dResolve.resolve({ ok: true });
  await p1;

  assert.equal(h1.serviceCloseDrawerCalls, 0);
  assert.equal(h1.fallbackCloseDrawerCalls, 0);
  assert.equal(h1.toastErrors.length, 0);

  const dReject = deferred();
  const h2 = createHarness(t, {
    storeState: { session: { entered: true } },
    netStatus: 'online',
    joinKnownImpl: () => dReject.promise,
  });
  h2.runtime.start();

  const p2 = h2.runtime.joinFriendRoom('ASYNC2');
  assert.deepEqual(h2.joinCalls, [{ type: 'room.join', code: 'ASYNC2' }]);
  h2.runtime.dispose();
  dReject.reject(new Error('late failure'));
  await p2;

  assert.equal(h2.toastErrors.length, 0);
  assert.equal(h2.serviceCloseDrawerCalls, 0);
  assert.equal(h2.fallbackCloseDrawerCalls, 0);
});
