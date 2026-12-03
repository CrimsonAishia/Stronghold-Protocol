// Explicit inherited social interface; room and match lifecycles remain in Lobby.
import { lobbySocialMethods } from './lobbySocial.js';

export class LobbySocialSupport {
  /** Verify an auth ticket presented in `hello` via the configured platform adapter. */
  verifyHello(ticket) {
    return lobbySocialMethods.verifyHello.call(this, ticket);
  }

  /** Whether hello tickets are verified against a configured platform backend. */
  requiresPlatformAuth() {
    return lobbySocialMethods.requiresPlatformAuth.call(this);
  }

  /** When no platform backend is configured, trust the BakaBox host-supplied accountId unless strict mode is on. */
  trustsClientAccountId() {
    return lobbySocialMethods.trustsClientAccountId.call(this);
  }

  /** Whether multiplayer requires a server-verified platform accountId (strict mode). */
  requiresVerifiedAccount() {
    return lobbySocialMethods.requiresVerifiedAccount.call(this);
  }

  /** Whether `session` passes multiplayer admission (login + optional verified account). */
  canUseMultiplayer(session) {
    return lobbySocialMethods.canUseMultiplayer.call(this, session);
  }

  /** Bump directory revision when a public coop room changes visibly. */
  bumpDirectory(room) {
    return lobbySocialMethods.bumpDirectory.call(this, room);
  }

  /** Deliver an invite status update to connected sessions of the host and recipient. */
  notifyInviteUpdate(inv) {
    return lobbySocialMethods.notifyInviteUpdate.call(this, inv);
  }

  /** Cancel pending invites for a room instance and notify connected participants. */
  invalidateRoomInvites(room, reason) {
    return lobbySocialMethods.invalidateRoomInvites.call(this, room, reason);
  }

  /** Handle account logout or switch on a session: cancel old invites and leave coop rooms if unverified/switched. */
  onAccountChange(session, prevAccountId, nextAccountId) {
    return lobbySocialMethods.onAccountChange.call(this, session, prevAccountId, nextAccountId);
  }


  setPublic(session, params) {
    return lobbySocialMethods.setPublic.call(this, session, params);
  }

  listRooms(session, msg = {}) {
    return lobbySocialMethods.listRooms.call(this, session, msg);
  }

  invite(session, params) {
    return lobbySocialMethods.invite.call(this, session, params);
  }

  inviteRespond(session, params) {
    return lobbySocialMethods.inviteRespond.call(this, session, params);
  }
}
