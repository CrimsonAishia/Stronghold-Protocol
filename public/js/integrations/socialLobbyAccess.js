// Lobby social integration: account-scoped public room preference and online action gating.

import { useEffect, useRef, useState } from '../../vendor/hooks.module.js';
import { ERR } from '../../../shared/constants.js';
import { t as defaultT } from '../../../shared/i18n.js';
import { net } from '../net.js';
import { loadPref as defaultLoadPref, savePref as defaultSavePref, useStore } from '../store.js';
import { confirmDialog as defaultConfirmDialog } from '../ui/components.js';
import { socialStore as defaultSocialStore } from '../social/store.js';
import { canPlayOnline as defaultCanPlayOnline } from '../social/sessionName.js';
import { refreshOnlineLogin as defaultRefreshOnlineLogin } from '../social/onlineAccess.js';

/** Preference key for remembered public-room creation, scoped to the active social account. */
export function publicRoomPrefKey(profile) {
  const id = profile?.uid || profile?.businessUserId || '';
  return id ? `lobby.createPublic.${id}` : '';
}

/** Read the account-scoped public-room preference (defaults to false). */
export function readPublicRoomPref(profile, loadPref = defaultLoadPref) {
  const key = publicRoomPrefKey(profile);
  return key ? loadPref(key, false) === true : false;
}

/** Persist the account-scoped public-room preference when an account id is available. */
export function writePublicRoomPref(profile, on, savePref = defaultSavePref) {
  const key = publicRoomPrefKey(profile);
  const next = on === true;
  if (key) savePref(key, next);
  return next;
}

/** Verify fresh online login state before online lobby actions. */
export function ensureOnlineLogin() {
  return defaultRefreshOnlineLogin();
}

/**
 * Create a `joinKnown` runner preserving fresh login checks and TEST_CONFIRM two-step confirmation.
 * @param {object} [deps]
 */
export function createJoinKnown({
  ensureOnlineLogin: ensureLogin = ensureOnlineLogin,
  request = (type, payload) => net.request(type, payload),
  confirm = defaultConfirmDialog,
  t = defaultT,
} = {}) {
  return async function joinKnown(type, key, extra = {}) {
    await ensureLogin();
    const payload = { code: key, ...(extra && typeof extra === 'object' ? extra : {}) };
    try { return await request(type, payload); } catch (err) {
      if (err?.code !== ERR.TEST_CONFIRM) throw err;
      const text = type === 'room.spectate'
        ? t('这是测试房间，不计入任何记录。确认观战？')
        : t('这是测试房间，不计入任何记录。确认加入？');
      if (await confirm({ title: t('测试'), text })) {
        await ensureLogin();
        return request(type, { ...payload, testAck: true });
      }
    }
  };
}

/**
 * Preact hook encapsulating social login status, auto-closing alliance modal on logout,
 * and account-scoped public-room creation preference.
 * @param {{ allyOpen?: boolean, onCloseAlly?: () => void }} [opts]
 */
export function useSocialLobbyAccess({ allyOpen = false, onCloseAlly } = {}) {
  const selfProfile = useStore((s) => s.selfProfile, Object.is, defaultSocialStore);
  const loggedIn = defaultCanPlayOnline(selfProfile);
  const publicPrefKey = publicRoomPrefKey(selfProfile);
  const [createPublic, setCreatePublicState] = useState(() => readPublicRoomPref(selfProfile));
  const closeRef = useRef(onCloseAlly);
  closeRef.current = onCloseAlly;

  useEffect(() => {
    if (!loggedIn && allyOpen) closeRef.current?.();
  }, [loggedIn, allyOpen]);

  useEffect(() => {
    setCreatePublicState(publicPrefKey ? defaultLoadPref(publicPrefKey, false) === true : false);
  }, [publicPrefKey]);

  const setCreatePublic = (on) => {
    const next = writePublicRoomPref(selfProfile, on);
    setCreatePublicState(next);
  };

  return {
    loggedIn,
    createPublic,
    setCreatePublic,
    ensureOnlineLogin,
  };
}
