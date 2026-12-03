// Behavioral tests for product integrations, using real controllers without an emulated browser DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function installGlobals(ctx) {
  const keys = ['localStorage', 'fetch'];
  const before = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const mem = new Map();
  const storage = {
    mem,
    getItem: (key) => mem.get(key) ?? null,
    setItem: (key, value) => mem.set(key, String(value)),
    removeItem: (key) => mem.delete(key),
  };
  globalThis.localStorage = storage;
  globalThis.fetch = async (url) => {
    try {
      const body = readFileSync(path.join(ROOT, 'data', String(url).split('/').pop()), 'utf8');
      return { ok: true, status: 200, json: async () => JSON.parse(body) };
    } catch {
      return { ok: false, status: 404, json: async () => ({}) };
    }
  };
  ctx.after(() => {
    for (const [key, descriptor] of before) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  return { storage };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flushMicrotasks(n = 8) {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

function makeFakeDoc(hidden = false) {
  const listeners = new Map();
  return {
    hidden,
    addEventListener(type, fn) {
      let set = listeners.get(type);
      if (!set) { set = new Set(); listeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    emitVisibility(nextHidden) {
      this.hidden = nextHidden;
      for (const fn of [...(listeners.get('visibilitychange') || [])]) fn();
    },
    listenerCount(type) {
      return listeners.get(type)?.size || 0;
    },
  };
}

function makeFakeTimers() {
  let seq = 0;
  const intervals = new Map();
  return {
    setIntervalFn(fn, ms) {
      const id = ++seq;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearIntervalFn(id) {
      intervals.delete(id);
    },
    tickIntervals() {
      for (const entry of [...intervals.values()]) entry.fn();
    },
    activeCount() {
      return intervals.size;
    },
  };
}

test('roomRadarController: polling, concurrent queuing, visibility, missing selection toast, and cleanup', async (t) => {
  installGlobals(t);
  const { createRoomRadarController } = await import('../../public/js/integrations/roomRadarController.js');

  const doc = makeFakeDoc(false);
  const timers = makeFakeTimers();
  const toasts = [];
  const toastErrors = [];
  const requests = [];
  let pending = [];

  const ctrl = createRoomRadarController({
    request: (type, fields) => {
      const d = deferred();
      requests.push({ type, fields, ...d });
      pending.push(d);
      return d.promise;
    },
    toast: (msg, level) => toasts.push({ msg, level }),
    toastError: (err) => toastErrors.push(err),
    doc,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
    t: (s) => s,
  });
  t.after(() => ctrl.dispose());

  // Inactive or offline does not poll
  ctrl.setContext({ active: false, online: true });
  ctrl.setContext({ active: true, online: false });
  assert.equal(requests.length, 0);
  assert.equal(timers.activeCount(), 0);
  assert.equal(doc.listenerCount('visibilitychange'), 0);

  // Becoming active & online starts polling and performs initial fetch
  ctrl.setContext({ active: true, online: true });
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].fields, { all: true });
  assert.equal(ctrl.getState().loading, true);
  assert.equal(timers.activeCount(), 1);
  assert.equal(doc.listenerCount('visibilitychange'), 1);

  // Concurrent refresh queues a single follow-up instead of overlapping
  void ctrl.refresh({ manual: true });
  void ctrl.refresh({ manual: false });
  assert.equal(requests.length, 1);

  pending[0].resolve({ rooms: [{ roomInstanceId: 'r1', code: 'AAAA' }] });
  await flushMicrotasks();

  assert.equal(requests.length, 2, 'queued refresh fires once after first completes');
  assert.equal(ctrl.getState().loading, false);
  assert.equal(ctrl.getState().directory.rooms.length, 1);

  ctrl.select('r1');
  pending[1].resolve({ rooms: [{ roomInstanceId: 'r1', code: 'AAAA' }] });
  await flushMicrotasks();
  assert.equal(ctrl.getState().selectedId, 'r1');

  // Hidden document skips interval poll
  doc.hidden = true;
  timers.tickIntervals();
  assert.equal(requests.length, 2);

  // Becoming visible triggers poll and clears missing selection with info toast
  doc.emitVisibility(false);
  assert.equal(requests.length, 3);
  pending[2].resolve({ rooms: [] });
  await flushMicrotasks();
  assert.equal(ctrl.getState().selectedId, null);
  assert.deepEqual(toasts, [{ msg: '所选房间已关闭或取消公开', level: 'info' }]);

  // Background failure sets staleError without toastError; manual failure calls toastError
  timers.tickIntervals();
  assert.equal(requests.length, 4);
  pending[3].reject(new Error('bg fail'));
  await flushMicrotasks();
  assert.equal(ctrl.getState().staleError, true);
  assert.equal(toastErrors.length, 0);

  void ctrl.refresh({ manual: true });
  assert.equal(requests.length, 5);
  const manualErr = new Error('manual fail');
  pending[4].reject(manualErr);
  await flushMicrotasks();
  assert.equal(toastErrors.length, 1);
  assert.equal(toastErrors[0], manualErr);

  // Closing while a request is in-flight prevents late updates and clears timers/listeners
  timers.tickIntervals();
  assert.equal(requests.length, 6);
  ctrl.setContext({ active: false, online: true });
  assert.equal(timers.activeCount(), 0);
  assert.equal(doc.listenerCount('visibilitychange'), 0);
  assert.equal(ctrl.getState().staleError, false);
  assert.equal(ctrl.getState().loading, false);
  assert.equal(ctrl.getState().refreshing, false);

  pending[5].resolve({ rooms: [{ roomInstanceId: 'r2', code: 'BBBB' }] });
  await flushMicrotasks();
  assert.equal(ctrl.getState().directory.rooms.length, 0, 'late response after close is ignored');

  // Reopen and verify dispose() stops everything including queued requests
  ctrl.setContext({ active: true, online: true });
  assert.equal(requests.length, 7);
  void ctrl.refresh();
  ctrl.dispose();
  assert.equal(timers.activeCount(), 0);
  assert.equal(doc.listenerCount('visibilitychange'), 0);
  pending[6].resolve({ rooms: [{ roomInstanceId: 'r3', code: 'CCCC' }] });
  await flushMicrotasks();
  assert.equal(requests.length, 7, 'queued request does not fire after dispose');
});

test('createDirectoryActions refreshes radar on stale directory errors and handles ALREADY on spectate', async (t) => {
  installGlobals(t);
  const { ERR } = await import('../../shared/constants.js');
  const { createDirectoryActions } = await import('../../public/js/integrations/roomRadarController.js');

  const refreshes = [];
  const toasts = [];
  const runCalls = [];
  let joinImpl = async () => ({ ok: true });

  const actions = createDirectoryActions({
    run: (kind, fn) => {
      runCalls.push(kind);
      return fn();
    },
    joinKnown: (...args) => joinImpl(...args),
    refresh: (opts) => refreshes.push(opts),
    toast: (msg, level) => toasts.push({ msg, level }),
    t: (s) => s,
  });

  joinImpl = async () => { throw Object.assign(new Error('not public'), { code: ERR.ROOM_NOT_PUBLIC }); };
  await assert.rejects(() => actions.joinDirectoryRoom({ code: 'ABCD', roomInstanceId: 'r1' }));
  assert.deepEqual(runCalls, ['join']);
  assert.deepEqual(refreshes, [{ manual: true, resetSelectionOnMissing: false }]);

  joinImpl = async () => { throw Object.assign(new Error('already'), { code: ERR.ALREADY }); };
  await actions.spectateDirectoryRoom({ code: 'ABCD', roomInstanceId: 'r1' });
  assert.deepEqual(runCalls, ['join', 'spectate']);
  assert.equal(refreshes.length, 1);
  assert.deepEqual(toasts, [{ msg: '你已经是该同盟的博士：先离开同盟，才能以观战身份进入', level: 'warn' }]);
});

test('socialLobbyAccess: account-scoped public pref and joinKnown TEST_CONFIRM / login gate', async (t) => {
  const { storage } = installGlobals(t);
  const { ERR } = await import('../../shared/constants.js');
  const {
    publicRoomPrefKey, readPublicRoomPref, writePublicRoomPref, createJoinKnown,
  } = await import('../../public/js/integrations/socialLobbyAccess.js');
  const { loadPref, savePref } = await import('../../public/js/store.js');

  const userA = { isLoggedIn: true, uid: 'uid-a', username: 'DoctorA' };
  const userB = { isLoggedIn: true, businessUserId: 'biz-b', username: 'DoctorB' };
  const guest = { isLoggedIn: false };

  assert.equal(publicRoomPrefKey(userA), 'lobby.createPublic.uid-a');
  assert.equal(publicRoomPrefKey(userB), 'lobby.createPublic.biz-b');
  assert.equal(publicRoomPrefKey(guest), '');

  writePublicRoomPref(userA, true, savePref);
  assert.equal(readPublicRoomPref(userA, loadPref), true);
  assert.equal(readPublicRoomPref(userB, loadPref), false);
  writePublicRoomPref(guest, true, savePref);
  assert.equal(storage.mem.size, 1);

  // createJoinKnown: login failure prevents request
  const sent = [];
  const deniedJoin = createJoinKnown({
    ensureOnlineLogin: async () => { throw Object.assign(new Error('login required'), { code: ERR.LOGIN_REQUIRED }); },
    request: async (type, payload) => { sent.push([type, payload]); },
    confirm: async () => true,
    t: (s) => s,
  });
  await assert.rejects(() => deniedJoin('room.join', 'ABCD'), { code: ERR.LOGIN_REQUIRED });
  assert.equal(sent.length, 0);

  // createJoinKnown: TEST_CONFIRM prompts, re-verifies login, and sends testAck only on confirm
  let loginPasses = 0;
  let confirmCalls = [];
  let shouldConfirm = true;
  const testJoin = createJoinKnown({
    ensureOnlineLogin: async () => {
      loginPasses += 1;
      if (loginPasses === 4) throw Object.assign(new Error('logged out'), { code: ERR.LOGIN_REQUIRED });
    },
    request: async (type, payload) => {
      sent.push([type, payload]);
      if (!payload.testAck) throw Object.assign(new Error('test confirm'), { code: ERR.TEST_CONFIRM });
      return { ok: true };
    },
    confirm: async (opts) => {
      confirmCalls.push(opts);
      return shouldConfirm;
    },
    t: (s) => s,
  });

  assert.deepEqual(await testJoin('room.spectate', 'QWER'), { ok: true });
  assert.equal(confirmCalls.length, 1);
  assert.match(confirmCalls[0].text, /确认观战/);
  assert.deepEqual(sent, [
    ['room.spectate', { code: 'QWER' }],
    ['room.spectate', { code: 'QWER', testAck: true }],
  ]);

  // Second login check fails after confirm -> testAck is NOT sent
  sent.length = 0;
  await assert.rejects(() => testJoin('room.join', 'QWER'), { code: ERR.LOGIN_REQUIRED });
  assert.deepEqual(sent, [['room.join', { code: 'QWER' }]]);

  // Cancelled confirm -> testAck is NOT sent
  sent.length = 0;
  loginPasses = 0;
  shouldConfirm = false;
  assert.equal(await testJoin('room.join', 'QWER'), undefined);
  assert.deepEqual(sent, [['room.join', { code: 'QWER' }]]);
});


test('room public toggle reports only accepted changes and propagates the request through the guard', async () => {
  const { toggleRoomPublic } = await import('../../public/js/integrations/roomSocialControls.js');
  const calls = [], toasts = [];
  let accepted = true;
  const deps = {
    run: async (kind, fn) => { assert.equal(kind, 'public'); await fn(); return accepted; },
    request: async (type, fields) => { calls.push([type, fields]); },
    toast: (message, kind) => toasts.push([message, kind]),
    t: (message) => message,
  };
  await toggleRoomPublic({ ...deps, room: { public: false } });
  assert.deepEqual(calls, [['room.setPublic', { public: true }]]);
  assert.deepEqual(toasts, [['已公开到房间雷达', 'info']]);
  accepted = false;
  await toggleRoomPublic({ ...deps, room: { public: true } });
  assert.deepEqual(calls.at(-1), ['room.setPublic', { public: false }]);
  assert.equal(toasts.length, 1, 'a refused change has no success toast');
});
