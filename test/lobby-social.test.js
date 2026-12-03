// test/lobby-social.test.js — regression tests for Lobby social delegation (auth, directory, invites).

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { Lobby } from '../server/lobby.js';
import { SessionRegistry } from '../server/net.js';
import { ERR } from '../shared/constants.js';
import { DEFAULT_VERSION } from '../shared/versions.js';

function createStubPlatform(overrides = {}) {
  return {
    isConfigured: () => ({ auth: false, friends: false, invites: false }),
    verifyAuthTicket: async () => ({ ok: false, error: 'platform_unavailable' }),
    verifyFriendship: async () => ({ ok: true, areFriends: true }),
    deliverInvite: async () => ({ ok: true }),
    ...overrides,
  };
}

function createHarness(t, { platform = createStubPlatform(), requireVerifiedAccount = false, inviteTtlMs, inviteCooldownMs } = {}) {
  let now = 1_700_000_000_000;
  const registry = new SessionRegistry({ now: () => now });
  const lobby = new Lobby({
    registry,
    now: () => now,
    options: {
      serverId: 'srv-test',
      platform,
      requireVerifiedAccount,
      ...(inviteTtlMs != null ? { inviteTtlMs } : {}),
      ...(inviteCooldownMs != null ? { inviteCooldownMs } : {}),
    },
  });
  t.after(() => lobby.shutdown());

  function makeSession(name, { loggedIn = true, accountId = null, connected = true } = {}) {
    const session = registry.create(name);
    const sent = [];
    session.ws = {
      readyState: 1,
      bufferedAmount: 0,
      send(data) {
        sent.push(JSON.parse(data));
      },
      terminate() {},
      close() {},
    };
    session.connected = connected;
    session.bakaboxLoggedIn = loggedIn;
    session.accountId = accountId;
    return {
      session,
      sent,
      take(type) {
        return sent.filter((m) => m.t === type);
      },
      clear() {
        sent.length = 0;
      },
    };
  }

  return {
    lobby,
    makeSession,
    advance(ms) {
      now += ms;
    },
  };
}

describe('Lobby social regression suite', () => {
  test('enforces login and verified-account admission while preserving auth capability contracts', async (t) => {
    const unconfigured = createHarness(t);
    assert.equal(unconfigured.lobby.requiresPlatformAuth(), false);
    assert.equal(unconfigured.lobby.trustsClientAccountId(), true);
    assert.equal(unconfigured.lobby.requiresVerifiedAccount(), false);
    const welcome = unconfigured.lobby.welcomeInfo();
    assert.equal(welcome.serverId, 'srv-test');
    assert.deepEqual(welcome.socialCaps, { auth: false, friends: true, invites: false });

    const guest = unconfigured.makeSession('Guest', { loggedIn: false });
    assert.equal(unconfigured.lobby.create(guest.session, { mode: 'coop', version: DEFAULT_VERSION }).error, ERR.LOGIN_REQUIRED);
    assert.equal(unconfigured.lobby.listRooms(guest.session, { all: true }).error, ERR.LOGIN_REQUIRED);
    assert.equal((await unconfigured.lobby.invite(guest.session, { targetAccountId: 'acc-2', requestId: 'r1' })).error, ERR.LOGIN_REQUIRED);

    const noAcc = unconfigured.makeSession('NoAcc', { loggedIn: true, accountId: null });
    assert.deepEqual(unconfigured.lobby.create(noAcc.session, { mode: 'coop', version: DEFAULT_VERSION }), { ok: true });
    assert.deepEqual(unconfigured.lobby.listRooms(noAcc.session, { rid: 1, all: true }), { ok: true });

    const strict = createHarness(t, { requireVerifiedAccount: true });
    assert.equal(strict.lobby.requiresPlatformAuth(), false);
    assert.equal(strict.lobby.trustsClientAccountId(), false);
    assert.equal(strict.lobby.requiresVerifiedAccount(), true);
    assert.deepEqual(strict.lobby.welcomeInfo().socialCaps, { auth: false, friends: false, invites: false });

    const strictNoAcc = strict.makeSession('StrictNoAcc', { loggedIn: true, accountId: null });
    assert.equal(strict.lobby.create(strictNoAcc.session, { mode: 'coop', version: DEFAULT_VERSION }).error, ERR.LOGIN_REQUIRED);
    assert.equal(strict.lobby.listRooms(strictNoAcc.session, { all: true }).error, ERR.LOGIN_REQUIRED);
    assert.equal((await strict.lobby.invite(strictNoAcc.session, { targetAccountId: 'acc-2', requestId: 'r2' })).error, ERR.LOGIN_REQUIRED);

    const seenTickets = [];
    const configured = createHarness(t, {
      platform: createStubPlatform({
        isConfigured: () => ({ auth: true, friends: true, invites: true }),
        verifyAuthTicket: async (ticket) => {
          seenTickets.push(ticket);
          return { ok: true, accountId: 'acc-verified', username: 'Doctor' };
        },
      }),
    });
    assert.equal(configured.lobby.requiresPlatformAuth(), true);
    assert.equal(configured.lobby.trustsClientAccountId(), false);
    assert.deepEqual(configured.lobby.welcomeInfo().socialCaps, { auth: true, friends: true, invites: true });
    assert.deepEqual(await configured.lobby.verifyHello('ticket-xyz'), { ok: true, accountId: 'acc-verified', username: 'Doctor' });
    assert.deepEqual(seenTickets, ['ticket-xyz']);
  });

  test('lists only public coop rooms with rid/revision/serverId and rejects non-host setPublic', (t) => {
    const { lobby, makeSession } = createHarness(t);
    const host = makeSession('Host', { loggedIn: true });
    const member = makeSession('Member', { loggedIn: true });
    const soloHost = makeSession('SoloHost', { loggedIn: true });
    const privHost = makeSession('PrivHost', { loggedIn: true });
    const viewer = makeSession('Viewer', { loggedIn: true });

    assert.deepEqual(lobby.create(host.session, { mode: 'coop', version: DEFAULT_VERSION }), { ok: true });
    const coopRoom = lobby.roomOf(host.session);
    assert.ok(coopRoom);
    assert.deepEqual(lobby.join(member.session, { code: coopRoom.code }), { ok: true });
    assert.deepEqual(lobby.create(soloHost.session, { mode: 'solo', version: DEFAULT_VERSION }), { ok: true });
    assert.deepEqual(lobby.create(privHost.session, { mode: 'coop', version: DEFAULT_VERSION, public: false }), { ok: true });

    assert.equal(lobby.setPublic(member.session, { public: true }).error, ERR.NOT_HOST);

    assert.deepEqual(lobby.listRooms(viewer.session, { rid: 10, all: true }), { ok: true });
    const initialList = viewer.take('room.listResult').at(-1);
    assert.equal(initialList.rid, 10);
    assert.equal(initialList.total, 0);
    assert.deepEqual(initialList.rooms, []);
    const rev0 = initialList.revision;

    assert.deepEqual(lobby.setPublic(host.session, { public: true }), { ok: true });
    viewer.clear();
    assert.deepEqual(lobby.listRooms(viewer.session, { rid: 11, all: true }), { ok: true });
    const publicList = viewer.take('room.listResult').at(-1);
    assert.equal(publicList.rid, 11);
    assert.ok(publicList.revision > rev0);
    assert.equal(publicList.total, 1);
    assert.equal(publicList.rooms.length, 1);
    assert.equal(publicList.rooms[0].code, coopRoom.code);
    assert.equal(publicList.rooms[0].roomInstanceId, coopRoom.roomInstanceId);
    assert.equal(publicList.rooms[0].serverId, 'srv-test');

    assert.deepEqual(lobby.setPublic(host.session, { public: false }), { ok: true });
    viewer.clear();
    assert.deepEqual(lobby.listRooms(viewer.session, { rid: 12, all: true }), { ok: true });
    const hiddenList = viewer.take('room.listResult').at(-1);
    assert.equal(hiddenList.rid, 12);
    assert.ok(hiddenList.revision > publicList.revision);
    assert.equal(hiddenList.total, 0);
    assert.deepEqual(hiddenList.rooms, []);
  });

  test('delivers invite, seats recipient on accept, and notifies both host and recipient', async (t) => {
    const { lobby, makeSession } = createHarness(t, {
      platform: createStubPlatform({
        isConfigured: () => ({ auth: true, friends: true, invites: true }),
      }),
    });
    const host = makeSession('Host', { loggedIn: true, accountId: 'acc-host' });
    const recipient = makeSession('Recipient', { loggedIn: true, accountId: 'acc-rcpt' });

    assert.deepEqual(lobby.create(host.session, { mode: 'coop', version: DEFAULT_VERSION }), { ok: true });
    const room = lobby.roomOf(host.session);
    assert.deepEqual(await lobby.invite(host.session, { targetAccountId: 'acc-rcpt', requestId: 'req-accept' }), { ok: true });

    const received = recipient.take('room.inviteReceived');
    assert.equal(received.length, 1);
    const { inviteId } = received[0].invite;
    assert.equal(received[0].invite.roomCode, room.code);

    host.clear();
    recipient.clear();
    assert.deepEqual(await lobby.inviteRespond(recipient.session, { inviteId, accept: true }), { ok: true });

    assert.equal(lobby.roomOf(recipient.session), room);
    assert.ok(room.seatOf(recipient.session.playerId));
    const hostUpdate = host.take('room.inviteUpdated').find((m) => m.invite.inviteId === inviteId);
    const rcptUpdate = recipient.take('room.inviteUpdated').find((m) => m.invite.inviteId === inviteId);
    assert.equal(hostUpdate?.invite.status, 'accepted');
    assert.equal(hostUpdate?.invite.reason, 'accepted');
    assert.equal(rcptUpdate?.invite.status, 'accepted');
    assert.ok(host.take('room.state').some((m) => m.seats.some((s) => s && s.playerId === recipient.session.playerId)));
  });

  test('declining invite leaves recipient unseated and notifies only invite participants', async (t) => {
    const { lobby, makeSession } = createHarness(t, {
      platform: createStubPlatform({
        isConfigured: () => ({ auth: true, friends: true, invites: false }),
      }),
    });
    const host = makeSession('Host', { loggedIn: true, accountId: 'acc-host' });
    const recipient = makeSession('Recipient', { loggedIn: true, accountId: 'acc-rcpt' });
    const bystander = makeSession('Bystander', { loggedIn: true, accountId: 'acc-other' });

    assert.deepEqual(lobby.create(host.session, { mode: 'coop', version: DEFAULT_VERSION }), { ok: true });
    assert.deepEqual(await lobby.invite(host.session, { targetAccountId: 'acc-rcpt', requestId: 'req-decline' }), { ok: true });

    const { inviteId } = recipient.take('room.inviteReceived')[0].invite;
    host.clear();
    recipient.clear();

    assert.deepEqual(await lobby.inviteRespond(recipient.session, { inviteId, accept: false }), { ok: true });

    assert.equal(lobby.roomOf(recipient.session), null);
    const hostUpdate = host.take('room.inviteUpdated').find((m) => m.invite.inviteId === inviteId);
    const rcptUpdate = recipient.take('room.inviteUpdated').find((m) => m.invite.inviteId === inviteId);
    assert.equal(hostUpdate?.invite.status, 'declined');
    assert.equal(hostUpdate?.invite.reason, 'declined');
    assert.equal(rcptUpdate?.invite.status, 'declined');
    assert.deepEqual(bystander.sent, []);
  });

  test('onAccountChange invalidates old invites and removes session from coop room with login_required', async (t) => {
    const { lobby, makeSession } = createHarness(t, {
      platform: createStubPlatform({
        isConfigured: () => ({ auth: true, friends: true, invites: false }),
      }),
    });
    const host = makeSession('Host', { loggedIn: true, accountId: 'acc-host' });
    const teammate = makeSession('Teammate', { loggedIn: true, accountId: 'acc-mate' });
    const recipient = makeSession('Recipient', { loggedIn: true, accountId: 'acc-rcpt' });

    assert.deepEqual(lobby.create(host.session, { mode: 'coop', version: DEFAULT_VERSION }), { ok: true });
    const room = lobby.roomOf(host.session);
    assert.deepEqual(lobby.join(teammate.session, { code: room.code }), { ok: true });
    assert.deepEqual(await lobby.invite(host.session, { targetAccountId: 'acc-rcpt', requestId: 'req-switch' }), { ok: true });

    const { inviteId } = recipient.take('room.inviteReceived')[0].invite;
    host.clear();
    recipient.clear();

    host.session.accountId = 'acc-host-2';
    lobby.onAccountChange(host.session, 'acc-host', 'acc-host-2');

    assert.equal(lobby.roomOf(host.session), null);
    assert.deepEqual(host.take('room.closed'), [{ t: 'room.closed', reason: 'login_required' }]);
    const rcptUpdate = recipient.take('room.inviteUpdated').find((m) => m.invite.inviteId === inviteId);
    assert.equal(rcptUpdate?.invite.status, 'cancelled');
    assert.equal(rcptUpdate?.invite.reason, 'account_changed');

    const respondRes = await lobby.inviteRespond(recipient.session, { inviteId, accept: true });
    assert.equal(respondRes.error, ERR.INVITE_NOT_FOUND);
    assert.equal(lobby.roomOf(recipient.session), null);
  });

  test('re-checks host and room state after async verifyFriendship before delivering invite', async (t) => {
    const pendingChecks = [];
    const { lobby, makeSession } = createHarness(t, {
      platform: createStubPlatform({
        isConfigured: () => ({ auth: true, friends: true, invites: false }),
        verifyFriendship: () => new Promise((resolve) => {
          pendingChecks.push(resolve);
        }),
      }),
    });
    const host = makeSession('Host', { loggedIn: true, accountId: 'acc-host' });
    const other = makeSession('Other', { loggedIn: true, accountId: 'acc-other' });
    const recipient = makeSession('Recipient', { loggedIn: true, accountId: 'acc-rcpt' });

    assert.deepEqual(lobby.create(host.session, { mode: 'coop', version: DEFAULT_VERSION }), { ok: true });
    const room = lobby.roomOf(host.session);
    assert.deepEqual(lobby.join(other.session, { code: room.code }), { ok: true });

    const hostLostPromise = lobby.invite(host.session, { targetAccountId: 'acc-rcpt', requestId: 'req-race-host' });
    assert.equal(pendingChecks.length, 1);
    assert.deepEqual(lobby.leave(host.session), { ok: true });
    pendingChecks.shift()({ ok: true, areFriends: true });
    assert.equal((await hostLostPromise).error, ERR.NOT_HOST);
    assert.equal(recipient.take('room.inviteReceived').length, 0);

    const roomDisposedPromise = lobby.invite(other.session, { targetAccountId: 'acc-rcpt', requestId: 'req-race-room' });
    assert.equal(pendingChecks.length, 1);
    assert.deepEqual(lobby.leave(other.session), { ok: true });
    pendingChecks.shift()({ ok: true, areFriends: true });
    assert.equal((await roomDisposedPromise).error, ERR.ROOM_NOT_FOUND);
    assert.equal(recipient.take('room.inviteReceived').length, 0);
  });

  test('rejects expired invites with INVITE_EXPIRED when fixed clock passes TTL', async (t) => {
    const { lobby, makeSession, advance } = createHarness(t, {
      inviteTtlMs: 5_000,
      platform: createStubPlatform({
        isConfigured: () => ({ auth: true, friends: true, invites: false }),
      }),
    });
    const host = makeSession('Host', { loggedIn: true, accountId: 'acc-host' });
    const recipient = makeSession('Recipient', { loggedIn: true, accountId: 'acc-rcpt' });

    assert.deepEqual(lobby.create(host.session, { mode: 'coop', version: DEFAULT_VERSION }), { ok: true });
    assert.deepEqual(await lobby.invite(host.session, { targetAccountId: 'acc-rcpt', requestId: 'req-expire' }), { ok: true });

    const { inviteId } = recipient.take('room.inviteReceived')[0].invite;
    advance(5_000);

    const res = await lobby.inviteRespond(recipient.session, { inviteId, accept: true });
    assert.equal(res.error, ERR.INVITE_EXPIRED);
    assert.equal(lobby.roomOf(recipient.session), null);
  });
});
