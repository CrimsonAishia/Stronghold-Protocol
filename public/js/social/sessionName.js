// Host profile names are display data only. Session ownership still uses the server's reconnect token.
import { sanitizeName } from '../ui/playerName.js';
import { sanitizeId } from '../integrations/bakaboxBridge.js';
import { getSocialService } from './service.js';

export function profileName(profile) {
  return profile?.isLoggedIn === true ? sanitizeName(profile.username) : '';
}

export function profileAccountId(profile) {
  if (profile?.isLoggedIn !== true) return null;
  for (const raw of [profile.uid, profile.businessUserId]) {
    const id = sanitizeId(raw);
    if (id && /^[A-Za-z0-9_\-.:]{1,64}$/.test(id)) return id;
  }
  return null;
}

export function canPlayOnline(profile) {
  return !!profileName(profile);
}

/** Keep entered sessions in sync even when the host bridge/profile arrives after boot. */
export function installSessionName({ net, store, socialStore }) {
  let disposed = false;
  let ticketGen = 0;
  const sync = () => {
    if (disposed || !store.get().session.entered || socialStore.get().profileChecked === false) return;
    const prof = socialStore.get().selfProfile;
    const name = profileName(prof);
    const accountId = name ? profileAccountId(prof) : null;
    net.setName(name || '游客', { guest: !name, loggedIn: !!name, avatarUrl: name ? prof?.avatar : null, accountId }); // i18n-ignore (server-assigned player name)
    const svc = getSocialService();
    if (name && svc && typeof svc.getAuthTicket === 'function' && socialStore.get().extendedCapabilities?.authTicket) {
      const gen = ++ticketGen;
      void svc.getAuthTicket().then((ticket) => {
        if (disposed || gen !== ticketGen || !ticket) return;
        const latestProf = socialStore.get().selfProfile;
        const latestName = profileName(latestProf);
        if (latestName === name && store.get().session.entered) {
          net.setName(latestName, {
            guest: false,
            loggedIn: true,
            avatarUrl: latestProf?.avatar || null,
            authTicket: ticket,
            accountId: profileAccountId(latestProf),
          });
        }
      });
    }
  };
  const unsubProfile = socialStore.subscribe(sync);
  const unsubSession = store.subscribe((state, prev) => {
    if (state.session.entered !== prev.session.entered || state.me.playerId !== prev.me.playerId) sync();
  });
  sync();
  return () => {
    if (disposed) return;
    disposed = true;
    ticketGen += 1;
    unsubProfile();
    unsubSession();
  };
}
