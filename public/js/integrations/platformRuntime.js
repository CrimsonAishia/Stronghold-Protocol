// Client platform integration runtime (BakaBox bridge, social service, session name, presence, invites).

import { t as defaultT } from '../../../shared/i18n.js';
import { createBakaboxBridge as defaultCreateBakaboxBridge } from './bakaboxBridge.js';
import { createSocialService as defaultCreateSocialService, getSocialService as defaultGetSocialService } from '../social/service.js';
import { socialStore as defaultSocialStore, setRoomShare as defaultSetRoomShare } from '../social/store.js';
import { installSessionName as defaultInstallSessionName, canPlayOnline as defaultCanPlayOnline } from '../social/sessionName.js';
import { installPresence as defaultInstallPresence } from '../social/presence.js';

/**
 * Create the client platform integration lifecycle controller.
 * Registers net invite listeners and store room-share cleanup immediately,
 * defers bridge/service/sessionName/presence startup to start(), and cleans everything in dispose().
 */
export function createPlatformIntegration({
  net,
  store,
  joinKnown,
  schedulePendingJoin,
  toast,
  toastError,
  socialStore = defaultSocialStore,
  setRoomShare = defaultSetRoomShare,
  getSocialService = defaultGetSocialService,
  createBakaboxBridge = defaultCreateBakaboxBridge,
  createSocialService = defaultCreateSocialService,
  installSessionName = defaultInstallSessionName,
  canPlayOnline = defaultCanPlayOnline,
  installPresence = defaultInstallPresence,
  t = defaultT,
  location: locationOverride,
} = {}) {
  let disposed = false;
  let started = false;
  let bridge = null;
  let service = null;
  let unsubSessionName = null;
  let presence = null;

  const resolveService = () => service || getSocialService();

  let unsubInviteReceived = net.on('room.inviteReceived', (msg) => {
    if (disposed) return;
    if (msg?.invite) resolveService()?.upsertInvite(msg.invite);
  });

  let unsubInviteUpdated = net.on('room.inviteUpdated', (msg) => {
    if (disposed) return;
    const inv = msg?.invite;
    if (!inv) return;
    resolveService()?.upsertInvite(inv);
    if (inv.status === 'declined' && inv.hostPlayerId === store.get().me?.playerId) {
      toast(t('好友婉拒了你的同盟邀请'), 'info');
    }
  });

  let unsubStore = store.subscribe((s, prev) => {
    if (disposed) return;
    // Clearing room share on room leave or match start
    if ((!s.room && prev.room) || (s.room?.inMatch && !prev.room?.inMatch)) {
      setRoomShare(false);
    }
  });

  function start() {
    if (disposed || started) return;
    started = true;
    // BakaBox integration: non-blocking startup
    bridge = createBakaboxBridge();
    service = createSocialService({ bridge });
    unsubSessionName = installSessionName({ net, store, socialStore });
    presence = installPresence({
      bridge,
      store,
      socialStore,
      getShareRoomCode: () => {
        if (disposed) return null;
        const s = store.get();
        if (!s.room || s.room.inMatch || s.room.mode !== 'coop' || s.room.public !== true) return null;
        if (!canPlayOnline(socialStore.get().selfProfile)) return null;
        return s.room.code || null;
      },
    });
  }

  async function joinFriendRoom(roomShare) {
    if (disposed) return;
    const code = typeof roomShare === 'string' ? roomShare : roomShare?.code;
    const origin = typeof roomShare === 'object' && roomShare ? roomShare.origin : null;
    if (!code) return;
    const loc = locationOverride !== undefined ? locationOverride : (typeof location !== 'undefined' ? location : null);
    if (origin && loc && loc.origin && origin !== loc.origin) {
      toast(t('该好友所在的游戏服务器与当前不同，暂不支持跨服直接加入'), 'warn');
      return;
    }
    const s = store.get();
    if (s.room) {
      if (s.room.code !== code) toast(t('你已在其他同盟中，请先离开当前同盟'), 'warn');
      return;
    }
    if (!s.session.entered || net.status !== 'online') {
      store.patch('ui', { pendingJoin: code });
      resolveService()?.closeDrawer();
      schedulePendingJoin();
      return;
    }
    try {
      await joinKnown('room.join', code);
      if (disposed) return;
      resolveService()?.closeDrawer();
    } catch (err) {
      if (disposed) return;
      toastError(err);
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;

    const uInviteReceived = unsubInviteReceived;
    const uInviteUpdated = unsubInviteUpdated;
    const uStore = unsubStore;
    const curPresence = presence;
    const uSessionName = unsubSessionName;
    const curService = service;
    const curBridge = bridge;

    unsubInviteReceived = null;
    unsubInviteUpdated = null;
    unsubStore = null;
    presence = null;
    unsubSessionName = null;
    service = null;
    bridge = null;

    if (typeof uInviteReceived === 'function') uInviteReceived();
    if (typeof uInviteUpdated === 'function') uInviteUpdated();
    if (typeof uStore === 'function') uStore();
    if (curPresence && typeof curPresence.dispose === 'function') curPresence.dispose();
    if (typeof uSessionName === 'function') uSessionName();
    if (curService && typeof curService.dispose === 'function') curService.dispose();
    if (curBridge && typeof curBridge.dispose === 'function') curBridge.dispose();
  }

  return {
    start,
    joinFriendRoom,
    dispose,
  };
}
