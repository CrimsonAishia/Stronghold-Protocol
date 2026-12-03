// server/social/lobbySocial.js — platform auth, public room directory, and directed invite logic for Lobby.

import { randomBytes } from 'node:crypto';
import { ERR } from '../../shared/constants.js';
import { sendSession } from '../net.js';
import { createPlatformClient } from '../platformClient.js';
import { queryRoomDirectory } from '../roomDirectory.js';
import { RoomInviteManager } from '../roomInvites.js';

const OK = Object.freeze({ ok: true });
const fail = (code, detail) => (detail ? { error: code, detail } : { error: code });

/**
 * Initialize social / platform / directory / invite state on a Lobby instance.
 * @param {any} lobby
 * @param {Record<string, any>} [options]
 */
export function initializeLobbySocial(lobby, options = {}) {
  lobby.serverId = options.serverId || (typeof process !== 'undefined' && process.env?.SP_SERVER_ID) || 'srv_' + randomBytes(4).toString('hex');
  lobby.platform = options.platform || createPlatformClient();
  lobby.requireVerifiedAccount = options.requireVerifiedAccount === true;
  lobby.directoryRevision = 0;
  lobby.invites = new RoomInviteManager({
    serverId: lobby.serverId,
    now: lobby.now,
    ttlMs: options.inviteTtlMs,
    cooldownMs: options.inviteCooldownMs,
  });
}

/**
 * Build social capability metadata merged into `welcome` frames.
 * @param {any} lobby
 */
export function socialWelcomeInfo(lobby) {
  const platCaps = lobby.platform.isConfigured();
  return {
    serverId: lobby.serverId,
    socialCaps: platCaps.friends
      ? platCaps
      : { auth: platCaps.auth, friends: !lobby.requireVerifiedAccount, invites: platCaps.invites },
  };
}

export const lobbySocialMethods = {
  /** Verify an auth ticket presented in `hello` via the configured platform adapter. */
  verifyHello(ticket) {
    return this.platform.verifyAuthTicket(ticket);
  },

  /** Whether hello tickets are verified against a configured platform backend. */
  requiresPlatformAuth() {
    return this.platform.isConfigured().auth === true;
  },

  /** When no platform backend is configured, trust the BakaBox host-supplied accountId unless strict mode is on. */
  trustsClientAccountId() {
    return this.platform.isConfigured().auth !== true && this.requireVerifiedAccount !== true;
  },

  /** Whether multiplayer requires a server-verified platform accountId (strict mode). */
  requiresVerifiedAccount() {
    return this.requireVerifiedAccount === true;
  },

  /** Whether `session` passes multiplayer admission (login + optional verified account). */
  canUseMultiplayer(session) {
    if (!session || session.bakaboxLoggedIn !== true) return false;
    if (this.requireVerifiedAccount && !session.accountId) return false;
    return true;
  },

  /** Bump directory revision when a public coop room changes visibly. */
  bumpDirectory(room) {
    if (!room || (room.mode === 'coop' && room.isPublic)) this.directoryRevision++;
  },

  /** Deliver an invite status update to connected sessions of the host and recipient. */
  notifyInviteUpdate(inv) {
    if (!inv) return;
    for (const s of this.registry.all()) {
      if (!s.connected) continue;
      if (s.accountId && (s.accountId === inv.targetAccountId || s.accountId === inv.hostAccountId)) {
        sendSession(s, { t: 'room.inviteUpdated', invite: inv });
      }
    }
  },

  /** Cancel pending invites for a room instance and notify connected participants. */
  invalidateRoomInvites(room, reason) {
    if (!room?.roomInstanceId) return;
    const changed = this.invites.invalidateRoom(room.roomInstanceId, reason);
    for (const inv of changed) this.notifyInviteUpdate(inv);
  },

  /** Handle account logout or switch on a session: cancel old invites and leave coop rooms if unverified/switched. */
  onAccountChange(session, prevAccountId, nextAccountId) {
    if (prevAccountId) {
      const changed = this.invites.invalidateAccount(prevAccountId, 'account_changed');
      for (const inv of changed) this.notifyInviteUpdate(inv);
    }
    const room = this.roomOf(session);
    if (room?.mode === 'coop' && (prevAccountId !== nextAccountId || !nextAccountId)) {
      const seat = room.seatOf(session.playerId);
      if (seat) seat.avatarUrl = null;
      this.removeMember(room, session.playerId);
      sendSession(session, { t: 'room.closed', reason: 'login_required' });
    }
  },

  /**
   * room.setPublic { public } (host, before match, co-op only): toggle directory visibility.
   */
  setPublic(session, { public: nextPublic }) {
    const room = this.roomOf(session);
    if (!room) return fail(ERR.NOT_IN_ROOM);
    if (room.spectatorOf(session.playerId)) return fail(ERR.SPECTATOR);
    if (room.hostId !== session.playerId) return fail(ERR.NOT_HOST);
    if (room.mode !== 'coop') return fail(ERR.BAD_TARGET, 'solo rooms cannot be public');
    if (room.match) return fail(ERR.ROOM_STARTED);
    this.dropReplay(room, session.playerId);
    const next = nextPublic === true;
    if (room.isPublic !== next) {
      room.isPublic = next;
      this.directoryRevision++;
      this.broadcastState(room);
    }
    return OK;
  },

  /**
   * room.list: return sanitized public co-op summaries (all rooms for the radar, or a legacy page).
   */
  listRooms(session, msg = {}) {
    if (!this.canUseMultiplayer(session)) return fail(ERR.LOGIN_REQUIRED);
    const result = queryRoomDirectory(
      this.rooms.values(),
      { serverId: this.serverId, revision: this.directoryRevision, now: this.now() },
      msg,
    );
    sendSession(session, {
      t: 'room.listResult',
      ...(msg.rid != null ? { rid: msg.rid } : {}),
      ...result,
    });
    return OK;
  },

  /**
   * room.invite { targetAccountId, requestId }: host sends a directed invitation to a verified friend.
   */
  async invite(session, { targetAccountId, requestId }) {
    if (!this.canUseMultiplayer(session)) return fail(ERR.LOGIN_REQUIRED);
    if (!session.accountId) {
      return fail(this.platform.isConfigured().auth ? ERR.LOGIN_REQUIRED : ERR.PLATFORM_UNAVAILABLE, 'account verification required');
    }
    const room = this.roomOf(session);
    if (!room) return fail(ERR.NOT_IN_ROOM);
    if (room.mode !== 'coop') return fail(ERR.BAD_TARGET, 'solo rooms cannot invite');
    if (room.match) return fail(ERR.ROOM_STARTED);
    if (room.hostId !== session.playerId) return fail(ERR.NOT_HOST);
    if (room.freeSeat() < 0) return fail(ERR.ROOM_FULL);
    if (targetAccountId === session.accountId) return fail(ERR.BAD_TARGET, 'cannot invite yourself');
    const checksFriendship = this.platform.isConfigured().friends === true;
    if (!checksFriendship && this.requireVerifiedAccount) {
      return fail(ERR.PLATFORM_UNAVAILABLE, 'friendship verification unavailable');
    }

    const senderAccountId = session.accountId;
    const roomInstanceId = room.roomInstanceId;
    if (checksFriendship) {
      const fRes = await this.platform.verifyFriendship(senderAccountId, targetAccountId);
      if (!fRes.ok) return fail(ERR.PLATFORM_UNAVAILABLE, fRes.error);
      if (!fRes.areFriends) return fail(ERR.NOT_FRIENDS);
    }

    if (room.disposed || room.roomInstanceId !== roomInstanceId) return fail(ERR.ROOM_NOT_FOUND);
    if (room.match) return fail(ERR.ROOM_STARTED);
    if (room.hostId !== session.playerId || session.accountId !== senderAccountId) return fail(ERR.NOT_HOST);
    if (room.freeSeat() < 0) return fail(ERR.ROOM_FULL);

    const targetSessions = [];
    for (const s of this.registry.all()) {
      if (s.connected && s.accountId === targetAccountId) targetSessions.push(s);
    }
    const lobbySessions = targetSessions.filter((s) => !this.roomOf(s));
    if (targetSessions.length > 0 && lobbySessions.length === 0) {
      const inMatch = targetSessions.some((s) => !!this.roomOf(s)?.match);
      return fail(ERR.BAD_TARGET, inMatch ? 'recipient_in_match' : 'recipient_in_room');
    }

    const created = this.invites.createOrReuse({ room, hostSession: session, targetAccountId, requestId });
    if (created.error === 'cooldown') return fail(ERR.INVITE_COOLDOWN);
    if (created.error === 'rate') return fail(ERR.RATE, 'invite rate limit');

    const inv = created.invite;
    let deliveredWs = false;
    for (const s of lobbySessions) {
      if (sendSession(s, { t: 'room.inviteReceived', invite: inv })) deliveredWs = true;
    }

    const platformDelivery = this.platform.isConfigured().invites;
    let deliveryError = !platformDelivery && !deliveredWs ? 'recipient_not_connected' : null;
    if (!created.idempotent && platformDelivery) {
      const dRes = await this.platform.deliverInvite(inv);
      if (!dRes.ok) deliveryError = dRes.error;
    }
    if (deliveryError && !deliveredWs) {
      if (!created.reused) {
        inv.status = 'cancelled';
        inv.reason = 'delivery_failed';
        inv.updatedAt = this.now();
        this.invites.byRequest.delete(`${senderAccountId}:${requestId}`);
        this.invites.cooldowns.delete(`${senderAccountId}:${targetAccountId}`);
      }
      return fail(ERR.PLATFORM_UNAVAILABLE, deliveryError);
    }
    return OK;
  },

  /**
   * room.inviteRespond { inviteId, accept, testAck? }: bound recipient accepts or declines an invitation.
   */
  async inviteRespond(session, { inviteId, accept, testAck }) {
    if (!this.canUseMultiplayer(session)) return fail(ERR.LOGIN_REQUIRED);
    if (!session.accountId) {
      return fail(this.platform.isConfigured().auth ? ERR.LOGIN_REQUIRED : ERR.PLATFORM_UNAVAILABLE, 'account verification required');
    }
    const inv = this.invites.get(inviteId);
    if (!inv) return fail(ERR.INVITE_NOT_FOUND);
    if (inv.targetAccountId !== session.accountId) return fail(ERR.BAD_TARGET, 'invite belongs to another account');
    if (inv.status === 'expired') return fail(ERR.INVITE_EXPIRED);
    if (inv.status !== 'pending') return fail(ERR.INVITE_NOT_FOUND, `invite ${inv.status}`);

    if (!accept) {
      inv.status = 'declined';
      inv.reason = 'declined';
      inv.updatedAt = this.now();
      this.notifyInviteUpdate(inv);
      return OK;
    }

    if (this.platform.isConfigured().friends) {
      const fRes = await this.platform.verifyFriendship(inv.hostAccountId, session.accountId);
      if (!fRes.ok) return fail(ERR.PLATFORM_UNAVAILABLE, fRes.error);
      if (!fRes.areFriends) {
        inv.status = 'cancelled';
        inv.reason = 'not_friends';
        inv.updatedAt = this.now();
        this.notifyInviteUpdate(inv);
        return fail(ERR.NOT_FRIENDS);
      }
    }

    const fresh = this.invites.get(inviteId);
    if (!fresh || fresh.status === 'expired') return fail(ERR.INVITE_EXPIRED);
    if (fresh.status !== 'pending') return fail(ERR.INVITE_NOT_FOUND, `invite ${fresh.status}`);

    const room = this.rooms.get(fresh.roomCode);
    if (!room || room.disposed || room.roomInstanceId !== fresh.roomInstanceId) {
      fresh.status = 'cancelled';
      fresh.reason = 'room_closed';
      fresh.updatedAt = this.now();
      this.notifyInviteUpdate(fresh);
      return fail(ERR.ROOM_NOT_FOUND);
    }
    if (room.hostId !== fresh.hostPlayerId) {
      fresh.status = 'cancelled';
      fresh.reason = 'host_changed';
      fresh.updatedAt = this.now();
      this.notifyInviteUpdate(fresh);
      return fail(ERR.INVITE_NOT_FOUND, 'host changed');
    }
    if (room.match) return fail(ERR.ROOM_STARTED);

    const cur = this.roomOf(session);
    if (cur && cur.match) return fail(ERR.ROOM_STARTED, 'leave your running match first');
    if (room.test && testAck !== true) return fail(ERR.TEST_CONFIRM);

    const idx = room.freeSeat();
    if (idx < 0) return fail(ERR.ROOM_FULL);

    if (cur === room && !room.spectatorOf(session.playerId)) {
      fresh.status = 'accepted';
      fresh.reason = 'accepted';
      fresh.updatedAt = this.now();
      this.notifyInviteUpdate(fresh);
      this.sendState(room, session);
      return OK;
    }

    if (room.versionVote) this.voidVersionVote(room, 'members');
    if (cur) this.removeMember(cur, session.playerId);
    room.seats[idx] = this.humanSeat(idx, session, room);
    session.roomCode = room.code;
    session.notice = null;
    session.pendingResult = null;
    if (!room.hostId) room.hostId = session.playerId;

    fresh.status = 'accepted';
    fresh.reason = 'accepted';
    fresh.updatedAt = this.now();
    this.notifyInviteUpdate(fresh);
    this.bumpDirectory(room);
    this.broadcastState(room);
    return OK;
  },
};
