// test/ui/session-name-lifecycle.test.js — installSessionName disposal lifecycle and async auth ticket cancellation tests.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore, initialState } from '../../public/js/store.js';
import { INITIAL_SOCIAL_STATE } from '../../public/js/social/store.js';
import { createSocialService } from '../../public/js/social/service.js';
import { installSessionName } from '../../public/js/social/sessionName.js';

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

async function createSessionNameHarness(t, getAuthTicket) {
  const store = createStore({
    ...initialState,
    me: { ...initialState.me },
    session: { entered: true },
  });
  const socialStore = createStore({ ...INITIAL_SOCIAL_STATE });
  const svc = createSocialService({
    bridge: {
      waitForReady: async () => {},
      isHostAvailable: () => false,
      getCapabilities: () => ({}),
    },
    store: socialStore,
    doc: null,
  });
  t.after(() => svc.dispose());

  await flushMicrotasks();

  svc.getAuthTicket = getAuthTicket;
  socialStore.set({
    selfProfile: { isLoggedIn: true, username: 'Doctor', uid: 'acc' },
    profileChecked: true,
    extendedCapabilities: { authTicket: true },
  });

  const setNameCalls = [];
  const net = {
    setName(name, meta) {
      setNameCalls.push({ name, meta });
    },
  };

  return { store, socialStore, net, setNameCalls };
}

test('installSessionName ignores a pending auth ticket that resolves after dispose', async (t) => {
  const pending = deferred();
  const h = await createSessionNameHarness(t, () => pending.promise);

  const dispose = installSessionName({ net: h.net, store: h.store, socialStore: h.socialStore });
  assert.equal(h.setNameCalls.length, 1);
  assert.equal(h.setNameCalls[0].meta.authTicket, undefined);

  dispose();
  dispose(); // idempotent

  pending.resolve('ticket-late');
  await flushMicrotasks();

  assert.equal(h.setNameCalls.length, 1);
});

test('installSessionName ignores a cached Promise.resolve auth ticket when disposed synchronously', async (t) => {
  const h = await createSessionNameHarness(t, () => Promise.resolve('ticket-cached'));

  const dispose = installSessionName({ net: h.net, store: h.store, socialStore: h.socialStore });
  dispose();
  assert.equal(h.setNameCalls.length, 1);

  await flushMicrotasks();

  assert.equal(h.setNameCalls.length, 1);
});

test('installSessionName ignores store and socialStore updates after dispose, including same-tick listener disposal', async (t) => {
  const h = await createSessionNameHarness(t, () => Promise.resolve('ticket-ignored'));

  let dispose = null;
  const unsubGuard = h.store.subscribe((state, prev) => {
    if (state.me.playerId !== prev.me.playerId) dispose?.();
  });
  t.after(() => unsubGuard());

  dispose = installSessionName({ net: h.net, store: h.store, socialStore: h.socialStore });
  assert.equal(h.setNameCalls.length, 1);

  await flushMicrotasks();
  assert.equal(h.setNameCalls.length, 2);

  // Trigger same-tick disposal from an earlier subscriber before sessionName's listener runs
  h.store.patch('me', { playerId: 'p2' });
  h.socialStore.set({ selfProfile: { isLoggedIn: true, username: 'Amiya', uid: 'acc-2' } });
  h.store.patch('session', { entered: false });
  h.store.patch('session', { entered: true });
  await flushMicrotasks();

  assert.equal(h.setNameCalls.length, 2);
});

test('installSessionName sends authTicket when active and not disposed', async (t) => {
  const h = await createSessionNameHarness(t, () => Promise.resolve('ticket-ok'));

  const dispose = installSessionName({ net: h.net, store: h.store, socialStore: h.socialStore });
  t.after(() => dispose());

  assert.equal(h.setNameCalls.length, 1);
  assert.deepEqual(h.setNameCalls[0], {
    name: 'Doctor',
    meta: { guest: false, loggedIn: true, avatarUrl: undefined, accountId: 'acc' },
  });

  await flushMicrotasks();

  assert.equal(h.setNameCalls.length, 2);
  assert.deepEqual(h.setNameCalls[1], {
    name: 'Doctor',
    meta: { guest: false, loggedIn: true, avatarUrl: null, authTicket: 'ticket-ok', accountId: 'acc' },
  });
});
