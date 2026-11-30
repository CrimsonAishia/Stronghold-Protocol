// Friends Drawer UI component (Preact + htm).
//
// Follows Stronghold Protocol design system and BakaBox integration spec.
// - Shared modal focus stack (`useModalFocus`) so Escape/Tab behave properly over AllianceSelect.
// - Fallback avatar rendering with error prevention.
// - Support for filter tabs (All / Online) and search query.
// - "Join Room" button when friend has shared active waiting room code.
// - "Invite" button when user is host of a waiting co-op room with open seats.

import { useEffect, useRef, useState } from '../../vendor/hooks.module.js';
import { ERR, INVITE_COOLDOWN_MS, MAX_SEATS } from '../../../shared/constants.js';
import { html, Button, MicroLabel, Tooltip, useModalFocus } from './components.js';
import { store, useStore } from '../store.js';
import { net } from '../net.js';
import { toast, toastError } from './toasts.js';
import { socialStore } from '../social/store.js';
import { getSocialService } from '../social/service.js';
import { filterFriends, isOnline } from '../social/friendModel.js';
import { sanitizeId } from '../integrations/bakaboxBridge.js';
import { t } from '../../../shared/i18n.js';
import { copyText } from './clipboard.js';

const WIRE_ID_RE = /^[A-Za-z0-9_\-.:]{1,64}$/;
function validWireId(raw) {
  const id = sanitizeId(raw);
  return id && WIRE_ID_RE.test(id) ? id : null;
}

function inviteTargetId(friend, socialCaps) {
  if (!socialCaps?.auth) {
    return validWireId(friend?.raw?.businessUserId) || validWireId(friend?.raw?.uid) || validWireId(friend?.id) || friend?.id || null;
  }
  return validWireId(friend?.id) || friend?.id || null;
}

function AvatarImage({ src, name }) {
  const [failed, setFailed] = useState(false);
  const firstChar = (name || '?').slice(0, 1).toUpperCase();

  if (!src || failed) {
    return html`<div class="friends-avatar" aria-hidden="true">${firstChar}</div>`;
  }

  return html`<div class="friends-avatar">
    <img src=${src} alt="" onError=${() => setFailed(true)} />
  </div>`;
}

function StatusPill({ status }) {
  let label = t('离线');
  if (status === 'online') label = t('在线');
  else if (status === 'in_run') label = t('作战中');
  else if (status === 'unknown') label = t('状态未知');

  return html`<span class="friend-status-pill is-${status}">${label}</span>`;
}

function inviteBlockedReason(friend) {
  if (friend.status === 'offline') return t('离线，暂不可邀请');
  if (friend.status === 'unknown') return t('状态未知，暂不可邀请');
  if (friend.status === 'in_run') return t('作战中，暂不可邀请');
  const activity = friend.progress?.activity;
  if (activity === 'room') return t('已在同盟中，暂不可邀请');
  if (activity && activity !== 'lobby') return t('不在大厅，暂不可邀请');
  return null;
}

function FriendRow({ friend, onJoinRoom, inviteCtx, onInvite, onCopyKey, inviteBusy, inviteCooldownUntil }) {
  const progress = friend.progress;
  const roomShare = progress?.roomShare;
  const roomCode = roomShare?.code;

  let progressText = progress?.statusLabel || '';
  if (progress?.detailText) {
    progressText = progressText ? `${progressText} · ${progress.detailText}` : progress.detailText;
  }

  const canInviteHere = inviteCtx.isWaitingCoopHost && inviteCtx.hasOpenSeat;
  const isFriendOnline = friend.status === 'online' || friend.status === 'in_run';
  const coolingDown = inviteCooldownUntil > Date.now();
  const blockedReason = inviteBlockedReason(friend);

  let inviteAction = null;
  if (canInviteHere) {
    if (blockedReason) {
      inviteAction = html`<span class="friend-invite-hint">${blockedReason}</span>`;
    } else if (!inviteCtx.invitesSupported) {
      inviteAction = html`<${Button}
        variant="ghost"
        size="sm"
        icon="copy"
        onClick=${onCopyKey}
        title=${inviteCtx.unavailableHint}
      >${t('复制密钥')}<//>`;
    } else {
      inviteAction = html`<${Button}
        variant="primary"
        size="sm"
        disabled=${inviteBusy || coolingDown}
        loading=${inviteBusy}
        onClick=${() => onInvite(friend)}
      >${coolingDown ? t('已发送邀请') : t('邀请加入')}<//>`;
    }
  }

  const showJoin = !inviteCtx.inRoom && !!roomCode && !!onJoinRoom;
  const showFooter = Boolean(progressText || showJoin || inviteAction || (!isFriendOnline && canInviteHere));

  return html`<div class="friend-item-card" data-friend-id=${friend.id}>
    <div class="friend-item-main">
      <${AvatarImage} src=${friend.avatar} name=${friend.name} />
      <div class="friend-item-meta">
        <div class="friend-item-name-row">
          <span class="friend-item-name" title=${friend.name}>${friend.name}</span>
          ${friend.tag ? html`<span class="friend-item-tag">#${friend.tag}</span>` : null}
        </div>
      </div>
      <${StatusPill} status=${friend.status} />
    </div>

    ${showFooter ? html`
      <div class="friend-progress-row">
        <span class="friend-progress-desc" title=${progressText}>${progressText || (friend.status === 'in_run' ? t('作战中') : (isFriendOnline ? t('在线') : t('离线')))}</span>
        <div class="friend-progress-actions">
          ${showJoin ? html`
            <${Button}
              variant="primary"
              size="sm"
              onClick=${() => onJoinRoom(roomShare)}
            >${t('加入同盟')}<//>
          ` : null}
          ${inviteAction}
        </div>
      </div>
    ` : null}
  </div>`;
}

export function FriendsDrawer({ service, onJoinRoom }) {
  const open = useStore((s) => s.drawerOpen, Object.is, socialStore);
  const loading = useStore((s) => s.loading, Object.is, socialStore);
  const error = useStore((s) => s.error, Object.is, socialStore);
  const isStale = useStore((s) => s.isStale, Object.is, socialStore);
  const selfProfile = useStore((s) => s.selfProfile, Object.is, socialStore);
  const friends = useStore((s) => s.friends, Object.is, socialStore);
  const filter = useStore((s) => s.filter, Object.is, socialStore);
  const searchQuery = useStore((s) => s.searchQuery, Object.is, socialStore);
  const room = useStore((s) => s.room);
  const myId = useStore((s) => s.me?.playerId);
  const accountId = useStore((s) => s.me?.accountId);
  const socialCaps = useStore((s) => s.server?.socialCaps);

  const [inviteBusy, setInviteBusy] = useState({});
  const [inviteCooldowns, setInviteCooldowns] = useState({});
  const [, setCooldownTick] = useState(0);

  const panelRef = useRef(null);
  useModalFocus(open, () => service?.closeDrawer(), panelRef);

  useEffect(() => {
    setInviteCooldowns({});
  }, [accountId, room?.roomInstanceId]);

  useEffect(() => {
    if (!open) return undefined;
    const now = Date.now();
    const soonest = Object.values(inviteCooldowns).reduce(
      (min, until) => (until > now && until < min ? until : min),
      Infinity,
    );
    if (!Number.isFinite(soonest)) return undefined;
    const timer = setTimeout(() => {
      const tNow = Date.now();
      setInviteCooldowns((prev) => {
        const next = {};
        let changed = false;
        for (const [k, until] of Object.entries(prev)) {
          if (until > tNow) next[k] = until;
          else changed = true;
        }
        return changed ? next : prev;
      });
      setCooldownTick((n) => n + 1);
    }, Math.max(50, soonest - now + 20));
    return () => clearTimeout(timer);
  }, [open, inviteCooldowns]);

  if (!open) return null;

  const filtered = filterFriends(friends, { filter, query: searchQuery });
  const onlineCount = friends.filter((f) => isOnline(f.status)).length;

  const seats = Array.isArray(room?.seats) ? room.seats : [];
  const occupiedSeats = seats.filter((s) => s && !s.left).length;
  const isWaitingCoopHost = Boolean(room && room.mode === 'coop' && !room.inMatch && room.hostId === myId);
  const hasOpenSeat = occupiedSeats < MAX_SEATS;
  const invitesSupported = Boolean(accountId && socialCaps?.friends);
  const unavailableHint = !socialCaps?.friends
    ? t('当前服务器未接入身份与好友验证，可复制密钥邀请')
    : t('当前账号尚未通过验证，可复制密钥邀请');

  const inviteCtx = {
    inRoom: !!room,
    isWaitingCoopHost,
    hasOpenSeat,
    invitesSupported,
    unavailableHint,
  };

  const handleInvite = async (friend) => {
    const targetAccountId = inviteTargetId(friend, socialCaps);
    if (!friend?.id || !targetAccountId || inviteBusy[friend.id]) return;
    const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    setInviteBusy((prev) => ({ ...prev, [friend.id]: true }));
    try {
      await net.request('room.invite', { targetAccountId, requestId });
      setInviteCooldowns((prev) => ({ ...prev, [friend.id]: Date.now() + INVITE_COOLDOWN_MS }));
      toast(t('已向 {name} 发送同盟邀请', { name: friend.name }), 'success');
    } catch (err) {
      if (err?.code === ERR.INVITE_COOLDOWN) {
        setInviteCooldowns((prev) => ({ ...prev, [friend.id]: Date.now() + INVITE_COOLDOWN_MS }));
      }
      toastError(err);
    } finally {
      setInviteBusy((prev) => {
        const next = { ...prev };
        delete next[friend.id];
        return next;
      });
    }
  };

  const handleCopyKey = async () => {
    if (!room?.code) return;
    const ok = await copyText(room.code);
    if (ok) toast(t('已复制同盟密钥 {code}', { code: room.code }), 'success');
    else toast(t('复制失败，请手动复制'), 'warn');
  };

  return html`<div
    class="friends-drawer-backdrop"
    role="presentation"
    onMouseDown=${(ev) => { if (ev.target === ev.currentTarget) service?.closeDrawer(); }}
  >
    <div
      class="friends-drawer-panel"
      ref=${panelRef}
      role="dialog"
      aria-modal="true"
      aria-label=${t('好友与同盟')}
      tabindex="-1"
    >
      <header class="friends-drawer-header">
        <div class="friends-drawer-title-group">
          <${MicroLabel} tone="mint">BAKABOX<//>
          <h2 class="friends-drawer-title">${t('好友列表')}</h2>
        </div>
        <${Button}
          variant="icon"
          icon="close"
          aria-label=${t('关闭')}
          onClick=${() => service?.closeDrawer()}
        />
      </header>

      <p class="friends-scope-note">${t('仅显示同玩本游戏的好友 · 在线数含作战中')}</p>
      ${isWaitingCoopHost && !invitesSupported ? html`<p class="friends-scope-note">${unavailableHint}</p>` : null}

      ${selfProfile && selfProfile.isLoggedIn !== false && (selfProfile.uid || selfProfile.username) ? html`
        <div class="friends-self-card">
          <${AvatarImage} src=${selfProfile.avatar} name=${selfProfile.username} />
          <div class="friends-self-info">
            <span class="friends-self-name">${selfProfile.username || t('玩家本人')}</span>
            <span class="friends-self-uid">UID: ${selfProfile.uid || selfProfile.businessUserId || '--'}</span>
          </div>
          <span class="friend-status-pill is-online">${t('本人在线')}</span>
        </div>
      ` : html`
        <div class="friends-self-card">
          <div class="friends-self-info">
            <span class="friends-self-name">${t('宿主环境未登录')}</span>
            <span class="friends-self-uid">${t('登录后可同步好友与进度')}</span>
          </div>
        </div>
      `}

      <div class="friends-controls">
        <div class="friends-search-row">
          <input
            type="search"
            class="friends-search-input"
            placeholder=${t('搜索昵称或编号...')}
            value=${searchQuery}
            onInput=${(ev) => service?.setSearchQuery(ev.target.value)}
          />
        </div>
        <div class="friends-filter-tabs">
          <button
            type="button"
            class="friends-tab-btn ${filter === 'all' ? 'is-active' : ''}"
            onClick=${() => service?.setFilter('all')}
          >
            ${t('全部')} (${friends.length})
          </button>
          <button
            type="button"
            class="friends-tab-btn ${filter === 'online' ? 'is-active' : ''}"
            onClick=${() => service?.setFilter('online')}
          >
            ${t('在线')} (${onlineCount})
          </button>
        </div>
      </div>

      ${isStale ? html`
        <div class="friends-stale-banner">
          <span>${t('正在更新好友数据，当前显示缓存')}</span>
          <${Button}
            variant="ghost"
            size="sm"
            onClick=${() => service?.refreshFriends()}
          >${t('重试')}<//>
        </div>
      ` : null}

      ${isWaitingCoopHost && !hasOpenSeat ? html`
        <div class="friends-room-note">${t('当前同盟席位已满，无法继续邀请好友')}</div>
      ` : null}

      <div class="friends-list">
        ${loading && friends.length === 0 ? html`
          <div class="friends-empty-box">
            <span class="friends-empty-title">${t('正在同步好友数据...')}</span>
          </div>
        ` : null}

        ${!loading && error && friends.length === 0 ? html`
          <div class="friends-empty-box">
            <span class="friends-empty-title">${t('同步失败，请检查宿主环境')}</span>
            <${Button}
              variant="primary"
              size="sm"
              onClick=${() => service?.refreshFriends()}
            >${t('重新加载')}<//>
          </div>
        ` : null}

        ${!loading && !error && friends.length === 0 ? html`
          <div class="friends-empty-box">
            <span class="friends-empty-title">${t('暂无同玩好友')}</span>
            <span class="t-lo">${t('好友从 BakaBox 运行本游戏后将在此显示')}</span>
          </div>
        ` : null}

        ${friends.length > 0 && filtered.length === 0 ? html`
          <div class="friends-empty-box">
            <span class="friends-empty-title">${t('未找到匹配的好友')}</span>
          </div>
        ` : null}

        ${filtered.map((friend) => html`
          <${FriendRow}
            key=${friend.id}
            friend=${friend}
            onJoinRoom=${onJoinRoom}
            inviteCtx=${inviteCtx}
            onInvite=${handleInvite}
            onCopyKey=${handleCopyKey}
            inviteBusy=${!!inviteBusy[friend.id]}
            inviteCooldownUntil=${inviteCooldowns[friend.id] || 0}
          />
        `)}
      </div>
    </div>
  </div>`;
}

/**
 * Topbar or lobby button to toggle friends drawer, showing online + in-run friend count when loaded.
 */
export function FriendsDrawerButton({ service, class: className = '', showCount = true, iconOnly = false }) {
  const available = useStore((s) => s.hostAvailable, Object.is, socialStore);
  const friends = useStore((s) => s.friends, Object.is, socialStore);
  const lastUpdated = useStore((s) => s.lastUpdated, Object.is, socialStore);
  const isStale = useStore((s) => s.isStale, Object.is, socialStore);
  const svc = service || getSocialService();
  if (!available || !svc) return null;

  const hasFreshCount = (lastUpdated != null || friends.length > 0) && !isStale;
  const onlineCount = hasFreshCount ? friends.filter((f) => isOnline(f.status)).length : null;
  const countTitle = hasFreshCount
    ? t('好友列表（在线与作战中 {n} 人）', { n: onlineCount })
    : t('好友列表（数据未加载或已过期）');

  if (iconOnly) {
    return html`<${Tooltip} text=${countTitle} placement="bottom">
      <${Button}
        variant="secondary"
        size="sm"
        square=${true}
        icon="users"
        class=${`friends-entry-btn friends-entry-btn--icon ${className}`.trim()}
        onClick=${() => svc.toggleDrawer()}
        aria-label=${countTitle}
      />
    <//>`;
  }

  return html`<${Button}
    variant="secondary"
    size="sm"
    icon="users"
    class=${`friends-entry-btn ${className}`.trim()}
    onClick=${() => svc.toggleDrawer()}
    title=${countTitle}
    aria-label=${countTitle}
  >
    ${t('好友')}${showCount && onlineCount !== null ? html` <span class="friends-entry-count num">${onlineCount}</span>` : null}
  <//>`;
}
