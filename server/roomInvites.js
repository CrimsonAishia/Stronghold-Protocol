// server/roomInvites.js — server-managed directed alliance invitations (ALLIANCE-LOBBY-PLAN §5).

import { randomBytes } from 'node:crypto';
import { INVITE_COOLDOWN_MS, INVITE_TTL_MS, MAX_SEATS } from '../shared/constants.js';

const SENDER_WINDOW_MS = 60_000;
const SENDER_WINDOW_LIMIT = 12;

/**
 * In-memory directed invitation manager (lifetime matches Lobby rooms).
 */
export class RoomInviteManager {
  /**
   * @param {{ serverId: string, now?: () => number, ttlMs?: number, cooldownMs?: number }} opts
   */
  constructor({ serverId, now = Date.now, ttlMs = INVITE_TTL_MS, cooldownMs = INVITE_COOLDOWN_MS }) {
    this.serverId = serverId;
    this.now = now;
    this.ttlMs = ttlMs;
    this.cooldownMs = cooldownMs;
    /** @type {Map<string, any>} inviteId -> record */
    this.invites = new Map();
    /** @type {Map<string, string>} `${senderAccountId}:${requestId}` -> inviteId */
    this.byRequest = new Map();
    /** @type {Map<string, number>} `${senderAccountId}:${targetAccountId}` -> lastSentAt */
    this.cooldowns = new Map();
    /** @type {Map<string, number[]>} senderAccountId -> timestamps */
    this.senderLog = new Map();
  }

  /** Sweep expired pending invites and return those transitioned to `'expired'`. */
  sweepExpired() {
    const t = this.now();
    const expired = [];
    for (const inv of this.invites.values()) {
      if (inv.status === 'pending' && t >= inv.expiresAt) {
        inv.status = 'expired';
        inv.reason = 'expired';
        inv.updatedAt = t;
        expired.push(inv);
      }
      // Prune old settled records after 2× TTL to keep memory bounded
      if (inv.status !== 'pending' && t - inv.updatedAt > this.ttlMs * 2) {
        this.invites.delete(inv.inviteId);
      }
    }
    return expired;
  }

  /** Look up an idempotent request before creating a new invite. */
  findByRequest(senderAccountId, requestId) {
    const id = this.byRequest.get(`${senderAccountId}:${requestId}`);
    return id ? this.invites.get(id) || null : null;
  }

  /** Check whether an active pending invite already exists for this room+host+target. */
  findPending(roomInstanceId, hostAccountId, targetAccountId) {
    this.sweepExpired();
    for (const inv of this.invites.values()) {
      if (inv.status === 'pending'
        && inv.roomInstanceId === roomInstanceId
        && inv.hostAccountId === hostAccountId
        && inv.targetAccountId === targetAccountId) {
        return inv;
      }
    }
    return null;
  }

  /** Check cooldown and aggregate sender rate limit. Returns null or `'cooldown'` | `'rate'`. */
  checkRate(senderAccountId, targetAccountId) {
    const t = this.now();
    const last = this.cooldowns.get(`${senderAccountId}:${targetAccountId}`);
    if (last !== undefined && t - last < this.cooldownMs) return 'cooldown';
    const recent = (this.senderLog.get(senderAccountId) || []).filter((ts) => t - ts < SENDER_WINDOW_MS);
    this.senderLog.set(senderAccountId, recent);
    if (recent.length >= SENDER_WINDOW_LIMIT) return 'rate';
    return null;
  }

  /**
   * Create (or reuse) a pending invite bound to the room instance, host, and target account.
   * @param {{
   *   room: any,
   *   hostSession: any,
   *   targetAccountId: string,
   *   requestId: string,
   * }} params
   */
  createOrReuse({ room, hostSession, targetAccountId, requestId }) {
    const t = this.now();
    const dup = this.findByRequest(hostSession.accountId, requestId);
    if (dup) return { invite: dup, reused: true, idempotent: true };

    const existing = this.findPending(room.roomInstanceId, hostSession.accountId, targetAccountId);
    if (existing) {
      this.byRequest.set(`${hostSession.accountId}:${requestId}`, existing.inviteId);
      return { invite: existing, reused: true, idempotent: false };
    }

    const rate = this.checkRate(hostSession.accountId, targetAccountId);
    if (rate) return { error: rate };

    let inviteId;
    do inviteId = 'inv_' + randomBytes(8).toString('hex'); while (this.invites.has(inviteId));

    const openSeats = room.seats.filter((s) => !s || s.left).length;
    const occupied = MAX_SEATS - openSeats;
    const inv = {
      inviteId,
      serverId: this.serverId,
      roomInstanceId: room.roomInstanceId,
      roomCode: room.code,
      hostPlayerId: hostSession.playerId,
      hostAccountId: hostSession.accountId,
      hostName: hostSession.name,
      hostAvatar: hostSession.avatarUrl || null,
      targetAccountId,
      version: room.version,
      difficulty: room.difficulty,
      modeId: room.modeId || null,
      test: room.test === true,
      occupiedSeats: occupied,
      maxSeats: MAX_SEATS,
      status: 'pending',
      reason: null,
      createdAt: t,
      expiresAt: t + this.ttlMs,
      updatedAt: t,
    };
    this.invites.set(inviteId, inv);
    this.byRequest.set(`${hostSession.accountId}:${requestId}`, inviteId);
    this.cooldowns.set(`${hostSession.accountId}:${targetAccountId}`, t);
    const list = this.senderLog.get(hostSession.accountId) || [];
    list.push(t);
    this.senderLog.set(hostSession.accountId, list);
    return { invite: inv, reused: false, idempotent: false };
  }

  /** Get an invite by ID, sweeping expiration first. */
  get(inviteId) {
    this.sweepExpired();
    return this.invites.get(inviteId) || null;
  }

  /**
   * Invalidate all pending invites for a room instance (start, dispose, host migration).
   * @param {string} roomInstanceId
   * @param {string} reason
   */
  invalidateRoom(roomInstanceId, reason) {
    const t = this.now();
    const changed = [];
    for (const inv of this.invites.values()) {
      if (inv.status === 'pending' && inv.roomInstanceId === roomInstanceId) {
        inv.status = 'cancelled';
        inv.reason = reason;
        inv.updatedAt = t;
        changed.push(inv);
      }
    }
    return changed;
  }

  /**
   * Cancel pending invites targeting or sent by `accountId` when that account signs out or switches.
   * @param {string} accountId
   * @param {string} [reason]
   */
  invalidateAccount(accountId, reason = 'account_changed') {
    if (!accountId) return [];
    const t = this.now();
    const changed = [];
    for (const inv of this.invites.values()) {
      if (inv.status === 'pending' && (inv.targetAccountId === accountId || inv.hostAccountId === accountId)) {
        inv.status = 'cancelled';
        inv.reason = reason;
        inv.updatedAt = t;
        changed.push(inv);
      }
    }
    return changed;
  }

  /** List active pending invites for a target account. */
  pendingFor(accountId) {
    if (!accountId) return [];
    this.sweepExpired();
    const out = [];
    for (const inv of this.invites.values()) {
      if (inv.status === 'pending' && inv.targetAccountId === accountId) out.push(inv);
    }
    return out;
  }
}
