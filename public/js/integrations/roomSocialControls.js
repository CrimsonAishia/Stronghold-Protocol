// Room-screen social & public-room controls extracted from screens/room.js.

import { html, Icon } from '../ui/components.js';
import { useStore } from '../store.js';
import { net } from '../net.js';
import { toast as defaultToast } from '../ui/toasts.js';
import { socialStore } from '../social/store.js';
import { getSocialService } from '../social/service.js';
import { t as defaultT } from '../../../shared/i18n.js';

/**
 * Toggle room public visibility via `room.setPublic` using the room's serialized `run` guard.
 * @param {{ room: any, run: Function, request?: Function, toast?: Function, t?: Function }} opts
 */
export async function toggleRoomPublic({
  room,
  run,
  request = (type, body) => net.request(type, body),
  toast = defaultToast,
  t = defaultT,
}) {
  const target = room?.public !== true;
  const ok = await run('public', () => request('room.setPublic', { public: target }));
  if (ok) toast(target ? t('已公开到房间雷达') : t('已取消公开房间'), 'info');
  return ok;
}

/**
 * Co-op room public switch (host) or read-only status badge (guests/spectators).
 */
export function RoomPublicControl({ room, isHost, online, busy, run, request, toast, t = defaultT }) {
  if (!room || room.mode === 'solo') return null;
  const isPublic = room.public === true;
  if (isHost) {
    return html`<button
      type="button"
      role="switch"
      aria-checked=${isPublic ? 'true' : 'false'}
      class=${`rs-key__public${isPublic ? ' is-on' : ''}`}
      disabled=${!online || busy === 'public' || room.inMatch}
      data-testid="room-public-toggle"
      onClick=${() => toggleRoomPublic({ room, run, request, toast, t })}
      title=${isPublic ? t('取消在房间雷达中公开') : t('公开到房间雷达，让其他博士可直接加入')}
      aria-label=${t('公开房间')}
    >
      <${Icon} name=${isPublic ? 'eye' : 'key'} />
      <span>${isPublic ? t('已公开') : t('公开房间')}</span>
    </button>`;
  }
  return html`<span
    class=${`rs-key__public is-ro${isPublic ? ' is-on' : ''}`}
    title=${t('由创建者设置是否公开')}
    data-testid="room-public-badge"
  >
    <${Icon} name=${isPublic ? 'eye' : 'key'} />
    <span>${isPublic ? t('已公开') : t('非公开')}</span>
  </span>`;
}

/**
 * Subscribe to host social availability and provide the drawer opener for seat invite buttons.
 */
export function useRoomSocialInvite() {
  const hostAvailable = useStore((s) => s.hostAvailable, Object.is, socialStore);
  const openFriends = () => getSocialService()?.openDrawer();
  return { hostAvailable, openFriends };
}
