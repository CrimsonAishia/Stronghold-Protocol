// test/fork-upstream-compat.test.js — compatibility regression tests for fork social/directory features on upstream Lobby.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { Lobby } from '../server/lobby.js';
import { SessionRegistry } from '../server/net.js';
import { lobbyOptionsFrom } from '../server/http/config.js';
import { buildRoomSummary } from '../server/roomDirectory.js';
import { ERR, MAX_SPECTATORS } from '../shared/constants.js';
import { validateC2S } from '../shared/protocol.js';
import { DEFAULT_VERSION } from '../shared/versions.js';

function createStubPlatform() {
  return {
    isConfigured: () => ({ auth: false, friends: false, invites: false }),
    verifyAuthTicket: async () => ({ ok: false, error: 'platform_unavailable' }),
    verifyFriendship: async () => ({ ok: true, areFriends: true }),
    deliverInvite: async () => ({ ok: true }),
  };
}

function createHarness(t, opts = {}) {
  let now = 1_700_000_000_000;
  const registry = new SessionRegistry({ now: () => now });
  const options = lobbyOptionsFrom({
    serverId: opts.serverId ?? 'srv-compat',
    platform: opts.platform ?? createStubPlatform(),
    requireVerifiedAccount: opts.requireVerifiedAccount ?? false,
    ...(opts.inviteTtlMs != null ? { inviteTtlMs: opts.inviteTtlMs } : {}),
    ...(opts.inviteCooldownMs != null ? { inviteCooldownMs: opts.inviteCooldownMs } : {}),
    ...(opts.maxSpectators !== undefined ? { maxSpectators: opts.maxSpectators } : {}),
  });
  const lobby = new Lobby({
    registry,
    now: () => now,
    content: opts.content ?? null,
    plugins: opts.plugins ?? null,
    options,
  });
  t.after(() => lobby.shutdown());

  function makeSession(name, { loggedIn = true, accountId = null } = {}) {
    const session = registry.create(name);
    const sent = [];
    session.ws = {
      readyState: 1,
      bufferedAmount: 0,
      send(data) { sent.push(JSON.parse(data)); },
      terminate() {},
      close() {},
    };
    session.connected = true;
    session.bakaboxLoggedIn = loggedIn;
    session.accountId = accountId;
    return {
      session,
      sent,
      take(type) { return sent.filter((m) => m.t === type); },
      clear() { sent.length = 0; },
    };
  }

  return { lobby, options, makeSession };
}

describe('Fork + upstream compatibility suite', () => {
  test('room.create with public:true and plugins:[] validates, enters directory, rejects guests, and overrides defaults', (t) => {
    const msg = { t: 'room.create', mode: 'coop', version: DEFAULT_VERSION, public: true, plugins: [] };
    assert.equal(validateC2S(msg), null);

    const vanillaCs = 'a'.repeat(64);
    const plugins = {
      defaultsFor: () => ({ ids: ['cosmetic_def'], skipped: [] }),
      resolve: (ids) => ({
        ok: true,
        set: {
          cs: vanillaCs,
          vs: 'b'.repeat(64),
          plugins: ids.map((id) => ({ id, version: '1.0.0', class: 'cosmetic', hash: 'c'.repeat(64) })),
          warnings: [],
          bytes: 12,
        },
      }),
      hold() {},
      release() {},
    };
    const { lobby, makeSession } = createHarness(t, { content: { cs: vanillaCs }, plugins });

    const guest = makeSession('Guest', { loggedIn: false });
    assert.equal(lobby.create(guest.session, msg).error, ERR.LOGIN_REQUIRED);

    const defaultHost = makeSession('DefaultHost', { loggedIn: true });
    assert.deepEqual(lobby.create(defaultHost.session, { mode: 'coop', version: DEFAULT_VERSION, public: true }), { ok: true });
    assert.equal(lobby.roomOf(defaultHost.session).content.plugins.length, 1);

    const cleanHost = makeSession('CleanHost', { loggedIn: true });
    assert.deepEqual(lobby.create(cleanHost.session, msg), { ok: true });
    const cleanRoom = lobby.roomOf(cleanHost.session);
    assert.equal(cleanRoom.isPublic, true);
    assert.equal(cleanRoom.content.plugins.length, 0);

    const viewer = makeSession('Viewer', { loggedIn: true });
    assert.deepEqual(lobby.listRooms(viewer.session, { rid: 1, all: true }), { ok: true });
    const list = viewer.take('room.listResult').at(-1);
    const cleanEntry = list.rooms.find((r) => r.roomInstanceId === cleanRoom.roomInstanceId);
    assert.ok(cleanEntry);
    assert.equal(cleanEntry.code, cleanRoom.code);
    assert.equal(cleanEntry.serverId, 'srv-compat');
    assert.equal(cleanEntry.pluginsCount, 0);
  });

  test('maxSpectators (1, 4, 8) stays consistent across welcome, room.state, directory summary, and spectate cap', (t) => {
    for (const cap of [1, 4, 8]) {
      const { lobby, makeSession } = createHarness(t, { maxSpectators: cap });
      assert.equal(lobby.welcomeInfo().maxSpectators, cap);

      const host = makeSession(`Host${cap}`, { loggedIn: true });
      const viewer = makeSession(`Viewer${cap}`, { loggedIn: true });
      assert.deepEqual(lobby.create(host.session, { mode: 'coop', version: DEFAULT_VERSION, public: true }), { ok: true });
      const room = lobby.roomOf(host.session);
      assert.equal(host.take('room.state').at(-1).maxSpectators, cap);

      assert.deepEqual(lobby.listRooms(viewer.session, { rid: cap, all: true }), { ok: true });
      let summary = viewer.take('room.listResult').at(-1).rooms[0];
      assert.equal(summary.maxSpectators, cap);
      assert.equal(summary.spectators, 0);
      assert.equal(summary.canSpectate, true);

      for (let i = 0; i < cap; i++) {
        const spec = makeSession(`Spec${cap}_${i}`, { loggedIn: true });
        assert.deepEqual(lobby.spectate(spec.session, { code: room.code, source: 'directory', roomInstanceId: room.roomInstanceId }), { ok: true });
        if (i === cap - 2) {
          viewer.clear();
          assert.deepEqual(lobby.listRooms(viewer.session, { rid: cap * 10 + i, all: true }), { ok: true });
          assert.equal(viewer.take('room.listResult').at(-1).rooms[0].canSpectate, true);
        }
      }

      const state = host.take('room.state').at(-1);
      assert.equal(state.maxSpectators, cap);
      assert.equal(state.spectators.length, cap);

      viewer.clear();
      assert.deepEqual(lobby.listRooms(viewer.session, { rid: cap * 100, all: true }), { ok: true });
      summary = viewer.take('room.listResult').at(-1).rooms[0];
      assert.equal(summary.maxSpectators, cap);
      assert.equal(summary.spectators, cap);
      assert.equal(summary.canSpectate, false);

      const extra = makeSession(`Extra${cap}`, { loggedIn: true });
      assert.equal(lobby.spectate(extra.session, { code: room.code, source: 'directory', roomInstanceId: room.roomInstanceId }).error, ERR.ROOM_FULL);
    }
  });

  test('omitted or legacy/invalid maxSpectators falls back to default 2', (t) => {
    const { lobby, makeSession } = createHarness(t);
    assert.equal(lobby.welcomeInfo().maxSpectators, undefined);

    const host = makeSession('HostDef', { loggedIn: true });
    const viewer = makeSession('ViewerDef', { loggedIn: true });
    assert.deepEqual(lobby.create(host.session, { mode: 'coop', version: DEFAULT_VERSION, public: true }), { ok: true });
    const room = lobby.roomOf(host.session);
    assert.equal(host.take('room.state').at(-1).maxSpectators, undefined);

    const s1 = makeSession('Spec1', { loggedIn: true });
    assert.deepEqual(lobby.spectate(s1.session, { code: room.code, source: 'directory', roomInstanceId: room.roomInstanceId }), { ok: true });
    assert.deepEqual(lobby.listRooms(viewer.session, { rid: 1, all: true }), { ok: true });
    let summary = viewer.take('room.listResult').at(-1).rooms[0];
    assert.equal(summary.maxSpectators, MAX_SPECTATORS);
    assert.equal(summary.canSpectate, true);

    const s2 = makeSession('Spec2', { loggedIn: true });
    assert.deepEqual(lobby.spectate(s2.session, { code: room.code, source: 'directory', roomInstanceId: room.roomInstanceId }), { ok: true });
    viewer.clear();
    assert.deepEqual(lobby.listRooms(viewer.session, { rid: 2, all: true }), { ok: true });
    summary = viewer.take('room.listResult').at(-1).rooms[0];
    assert.equal(summary.maxSpectators, MAX_SPECTATORS);
    assert.equal(summary.canSpectate, false);

    const s3 = makeSession('Spec3', { loggedIn: true });
    assert.equal(lobby.spectate(s3.session, { code: room.code, source: 'directory', roomInstanceId: room.roomInstanceId }).error, ERR.ROOM_FULL);

    for (const bad of [undefined, 0, 99, '4']) {
      const legacy = buildRoomSummary({ ...room, seatOf: (id) => room.seatOf(id), maxSpectators: bad, spectators: [{}] }, 'srv-compat');
      assert.equal(legacy.maxSpectators, 2);
      assert.equal(legacy.canSpectate, true);
    }
  });

  test('room.join/room.spectate keep directory fields & checks, and room.invite validators stay valid', (t) => {
    for (const type of ['room.join', 'room.spectate']) {
      assert.equal(validateC2S({ t: type, code: 'ABCD', source: 'directory', roomInstanceId: 'rm_1234abcd' }), null);
      assert.notEqual(validateC2S({ t: type, code: 'ABCD', source: 'radar', roomInstanceId: 'rm_1234abcd' }), null);
      assert.notEqual(validateC2S({ t: type, code: 'ABCD', source: 123 }), null);
      assert.notEqual(validateC2S({ t: type, code: 'ABCD', roomInstanceId: 123 }), null);
      assert.notEqual(validateC2S({ t: type, code: 'ABCD', roomInstanceId: 'bad id!' }), null);
    }
    assert.equal(validateC2S({ t: 'room.invite', targetAccountId: 'acc_2', requestId: 'req_1' }), null);
    assert.notEqual(validateC2S({ t: 'room.invite', targetAccountId: 123, requestId: 'req_1' }), null);
    assert.equal(validateC2S({ t: 'room.inviteRespond', inviteId: 'inv_1', accept: true }), null);
    assert.notEqual(validateC2S({ t: 'room.inviteRespond', inviteId: 'inv_1', accept: 'yes' }), null);

    const { lobby, makeSession } = createHarness(t);
    const host = makeSession('Host', { loggedIn: true });
    const guest = makeSession('Joiner', { loggedIn: true });
    assert.deepEqual(lobby.create(host.session, { mode: 'coop', version: DEFAULT_VERSION, public: false }), { ok: true });
    const room = lobby.roomOf(host.session);
    assert.equal(lobby.join(guest.session, { code: room.code, source: 'directory', roomInstanceId: room.roomInstanceId }).error, ERR.ROOM_NOT_PUBLIC);
    assert.equal(lobby.spectate(guest.session, { code: room.code, source: 'directory', roomInstanceId: room.roomInstanceId }).error, ERR.ROOM_NOT_PUBLIC);
    assert.equal(lobby.join(guest.session, { code: room.code, source: 'code', roomInstanceId: 'rm_wrong' }).error, ERR.ROOM_NOT_FOUND);
    assert.equal(lobby.spectate(guest.session, { code: room.code, source: 'code', roomInstanceId: 'rm_wrong' }).error, ERR.ROOM_NOT_FOUND);
  });

  test('lobbyOptionsFrom preserves social, invite, and maxSpectators options for Lobby', (t) => {
    const stubPlatform = createStubPlatform();
    const { lobby, options, makeSession } = createHarness(t, {
      platform: stubPlatform,
      serverId: 'srv-preserved',
      requireVerifiedAccount: true,
      inviteTtlMs: 45_000,
      inviteCooldownMs: 3_000,
      maxSpectators: 4,
    });
    assert.equal(options.platform, stubPlatform);
    assert.equal(options.serverId, 'srv-preserved');
    assert.equal(options.requireVerifiedAccount, true);
    assert.equal(options.inviteTtlMs, 45_000);
    assert.equal(options.inviteCooldownMs, 3_000);
    assert.equal(options.maxSpectators, 4);

    assert.equal(lobby.platform, stubPlatform);
    assert.equal(lobby.serverId, 'srv-preserved');
    assert.equal(lobby.requiresVerifiedAccount(), true);
    assert.equal(lobby.invites.ttlMs, 45_000);
    assert.equal(lobby.invites.cooldownMs, 3_000);
    assert.equal(lobby.welcomeInfo().maxSpectators, 4);

    const noAcc = makeSession('NoAccount', { loggedIn: true, accountId: null });
    assert.equal(lobby.create(noAcc.session, { mode: 'coop', version: DEFAULT_VERSION }).error, ERR.LOGIN_REQUIRED);
  });
});
