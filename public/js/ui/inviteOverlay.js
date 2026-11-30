// Directed alliance invitation notification host (ALLIANCE-LOBBY-PLAN §5.2).

import { useEffect, useState } from '../../vendor/hooks.module.js';
import { DIFFICULTY_NAMES, ERR } from '../../../shared/constants.js';
import { html, Button, Icon, MicroLabel, confirmDialog } from './components.js';
import { store, useStore } from '../store.js';
import { socialStore } from '../social/store.js';
import { getSocialService } from '../social/service.js';
import { refreshOnlineLogin } from '../social/onlineAccess.js';
import { net } from '../net.js';
import { toast, toastError } from './toasts.js';
import { versionLabel } from '../versions.js';
import { t } from '../../../shared/i18n.js';

export function InviteHost() {
  const invites = useStore((s) => s.pendingInvites, Object.is, socialStore);
  const busyId = useStore((s) => s.inviteRespondBusyId, Object.is, socialStore);
  const serverId = useStore((s) => s.server?.serverId);
  const room = useStore((s) => s.room);
  const [now, setNow] = useState(() => Date.now());

  const active = Array.isArray(invites) ? invites.filter((inv) => inv && inv.status === 'pending' && inv.expiresAt > now) : [];

  useEffect(() => {
    if (!active.length) return undefined;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active.length]);

  if (!active.length) return null;
  const inv = active[0];
  const secs = Math.max(0, Math.ceil((inv.expiresAt - now) / 1000));
  const diffName = DIFFICULTY_NAMES[inv.difficulty] ? t(DIFFICULTY_NAMES[inv.difficulty]) : (inv.difficulty || '');
  const roomTitle = t('{name}的同盟', { name: inv.hostName || t('博士') });
  const seatsText = inv.occupiedSeats != null ? `${inv.occupiedSeats}/${inv.maxSeats || 4}` : '';

  const respond = async (accept) => {
    if (busyId) return;
    const svc = getSocialService();
    if (accept) {
      if (inv.origin && typeof location !== 'undefined' && location.origin && inv.origin !== location.origin) {
        toast(t('该邀请来自其他服务器，暂不支持跨服直接加入'), 'warn');
        return;
      }
      if (inv.serverId && serverId && inv.serverId !== serverId) {
        toast(t('该邀请来自其他服务器，暂不支持跨服直接加入'), 'warn');
        return;
      }
      if (room?.inMatch) {
        toast(t('你正在进行模拟，无法接受邀请加入其他同盟'), 'warn');
        return;
      }
      if (room && room.code !== inv.roomCode) {
        const ok = await confirmDialog({
          title: t('加入新同盟'),
          text: t('你当前已在其他同盟中，接受邀请将离开当前同盟。确定加入吗？'),
          okText: t('接受邀请'),
        });
        if (!ok) return;
      }
    }
    socialStore.set({ inviteRespondBusyId: inv.inviteId });
    try {
      if (accept) await refreshOnlineLogin();
      try {
        await net.request('room.inviteRespond', { inviteId: inv.inviteId, accept });
      } catch (err) {
        if (accept && err?.code === ERR.TEST_CONFIRM) {
          const ok = await confirmDialog({ title: t('测试'), text: t('这是测试房间，不计入任何记录。确认加入？') });
          if (ok) {
            await refreshOnlineLogin();
            await net.request('room.inviteRespond', { inviteId: inv.inviteId, accept: true, testAck: true });
          } else {
            return;
          }
        } else {
          throw err;
        }
      }
      svc?.removeInvite(inv.inviteId);
      if (accept) svc?.closeDrawer();
    } catch (err) {
      toastError(err);
      if (err?.code === ERR.INVITE_NOT_FOUND || err?.code === ERR.INVITE_EXPIRED || err?.code === ERR.ROOM_NOT_FOUND) {
        svc?.removeInvite(inv.inviteId);
      }
    } finally {
      socialStore.set({ inviteRespondBusyId: null });
    }
  };

  return html`<aside class="invite-toast-host" role="region" aria-label=${t('同盟邀请')}>
    <div class="invite-card brackets" data-testid="invite-card">
      <div class="invite-card__head">
        <${MicroLabel} tone="mint">ALLIANCE INVITE<//>
        <span class="invite-card__ttl num">${secs}s</span>
      </div>
      <div class="invite-card__body">
        <div class="invite-card__title">
          <${Icon} name="users" />
          <strong>${roomTitle}</strong>
          ${inv.test ? html`<span class="invite-card__tag">${t('测试')}</span>` : null}
        </div>
        <p class="invite-card__meta">
          ${inv.hostName ? t('邀请人：{name}', { name: inv.hostName }) : ''}
          ${inv.version ? ` · ${versionLabel(inv.version)}` : ''}
          ${diffName ? ` · ${diffName}` : ''}
          ${seatsText ? ` · ${seatsText}` : ''}
        </p>
      </div>
      <div class="invite-card__actions">
        <${Button} variant="ghost" size="sm" disabled=${busyId === inv.inviteId} onClick=${() => respond(false)}>${t('拒绝')}<//>
        <${Button} variant="primary" size="sm" loading=${busyId === inv.inviteId} onClick=${() => respond(true)}>${t('接受')}<//>
      </div>
    </div>
  </aside>`;
}
