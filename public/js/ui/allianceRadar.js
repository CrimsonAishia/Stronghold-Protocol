// One live radar: every room keeps a compact avatar card; hover/focus/tap expands actions in place.
import { useEffect, useMemo, useRef, useState } from '../../vendor/hooks.module.js';
import { DIFFICULTY_COLORS, DIFFICULTY_NAMES, MAX_SPECTATORS } from '../../../shared/constants.js';
import { html, Button, Icon, Spinner } from './components.js';
import { TestMark } from './testConsole.js';
import { versionLabel } from '../versions.js';
import { t } from '../../../shared/i18n.js';
import { reconcileRoomBindings, layoutRadar, autoRoomName, roomStatusMeta, roomOccupiedSeats } from './allianceRadarModel.js';

const EMPTY_ROOMS = [];

function HostAvatar({ src, name }) {
  const [bad, setBad] = useState(false);
  useEffect(() => { setBad(false); }, [src]);
  return html`<span class=${`radar-avatar${!src || bad ? ' is-fallback' : ''}`} aria-hidden="true">
    ${src && !bad ? html`<img src=${src} alt="" loading="lazy" referrerpolicy="no-referrer" onError=${() => setBad(true)} />` : (name || '?').slice(0, 1).toUpperCase()}
  </span>`;
}

function Status({ room }) {
  const status = roomStatusMeta(room, t);
  return html`<span class=${`radar-status is-${status.key}`}><${Icon} name=${status.icon} />${status.label}</span>`;
}

function useRadarSize(ref) {
  const [size, setSize] = useState({ width: 760, height: 440 });
  useEffect(() => {
    const node = ref.current;
    if (!node || typeof window === 'undefined') return undefined;
    const measure = () => {
      const width = node.clientWidth;
      const height = node.clientHeight;
      if (width && height) setSize((prev) => prev.width === width && prev.height === height ? prev : { width, height });
    };
    measure();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    observer?.observe(node);
    window.addEventListener('resize', measure);
    return () => { observer?.disconnect(); window.removeEventListener('resize', measure); };
  }, []);
  return size;
}

export function AllianceRadar({ directory, loading, refreshing, staleError, selectedId, busy, online,
  onRefresh, onSelect, onJoinRoom, onSpectateRoom, onOpenGuide }) {
  const rooms = Array.isArray(directory?.rooms) ? directory.rooms : EMPTY_ROOMS;
  const viewportRef = useRef(null);
  const headingRef = useRef(null);
  const blipRefs = useRef(new Map());
  const prevBindings = useRef(new Map());
  const drag = useRef(null);
  const closeTimer = useRef(null);
  const size = useRadarSize(viewportRef);
  const [origin, setOrigin] = useState({ left: 0, top: 0 });
  const [hoveredId, setHoveredId] = useState(null);
  const activeId = hoveredId || selectedId;
  const bindings = useMemo(() => {
    const next = reconcileRoomBindings(prevBindings.current, rooms);
    prevBindings.current = next;
    return next;
  }, [rooms]);
  const layout = useMemo(() => layoutRadar(rooms, bindings, { ...size, ...origin }, activeId), [rooms, bindings, size, origin, activeId]);
  const prevSelected = useRef(null);
  useEffect(() => {
    if (prevSelected.current && !rooms.some((room) => room.roomInstanceId === prevSelected.current)
      && typeof document !== 'undefined' && (!document.activeElement || document.activeElement === document.body)) {
      (blipRefs.current.get(rooms[0]?.roomInstanceId) || headingRef.current)?.focus?.();
    }
    prevSelected.current = selectedId;
  }, [selectedId, rooms]);
  useEffect(() => () => { clearTimeout(closeTimer.current); }, []);
  const show = (id) => { clearTimeout(closeTimer.current); setHoveredId(id); };
  const deferClose = () => {
    clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => {
      if (typeof document === 'undefined' || !document.activeElement?.closest?.('.radar-card')) setHoveredId(null);
    }, 180);
  };
  const centerRadar = () => {
    setOrigin({ left: (layout.width - size.width) / 2, top: (layout.height - size.height) / 2 });
  };
  const revealRoom = (id, point = false) => {
    const entry = (point ? layout.entries : layout.cards).find((item) => item.room.roomInstanceId === id);
    if (!entry) return;
    const x = point ? entry.x - 22 : entry.cardX;
    const y = point ? entry.y - 22 : entry.cardTop;
    const width = point ? 44 : entry.cardWidth;
    const height = point ? 44 : 112;
    setOrigin((prev) => ({
      left: x < prev.left + 8 ? x - 8 : x + width > prev.left + size.width - 8 ? x + width - size.width + 8 : prev.left,
      top: y < prev.top + 8 ? y - 8 : y + height > prev.top + size.height - 8 ? y + height - size.height + 8 : prev.top,
    }));
  };
  const roomLabel = (room) => t('{title}，{diff}，{occ}/{max} 人，{status}', {
    title: autoRoomName(room, t), diff: DIFFICULTY_NAMES[room.difficulty] ? t(DIFFICULTY_NAMES[room.difficulty]) : room.difficulty,
    occ: roomOccupiedSeats(room), max: room.maxSeats || 4, status: roomStatusMeta(room, t).label,
  });
  const displaced = origin.left !== 0 || origin.top !== 0;

  return html`<div class="radar-panel">
    <div class="radar-heading"><div><span class="radar-eyebrow" aria-hidden="true">ALLIANCE / LIVE SIGNALS</span>
      <h3 ref=${headingRef} tabindex="-1">${t('公开同盟')}<span class="radar-heading__count num">${rooms.length}</span></h3></div>
      <span class="radar-heading__hint">${t('悬停或点击房间卡片，加入同盟或观战')}</span>
    </div>
    ${staleError ? html`<div class="radar-stale-banner" role="status"><${Icon} name="warn" />
      <span>${directory ? t('刷新失败，当前显示缓存数据（部分房间可能已变动）') : t('无法加载公开同盟，请重试')}</span>
      <${Button} variant="ghost" loading=${refreshing} disabled=${!online} onClick=${() => onRefresh({ manual: true })}>${t('重试')}<//></div>` : null}
    <div class="radar-map-shell">
      <div class="radar-field" aria-hidden="true" style=${`--scan-size:${Math.hypot(size.width, size.height) * 2}px`}>
        <svg viewBox=${`0 0 ${size.width} ${size.height}`} focusable="false"><g class="radar-rings">
          ${Array.from({ length: Math.ceil(Math.hypot(size.width, size.height) / 160) }, (_, i) => html`<circle key=${i} cx=${size.width / 2} cy=${size.height / 2} r=${(i + 1) * 100} />`)}
          <line x1="0" y1=${size.height / 2} x2=${size.width} y2=${size.height / 2} /><line x1=${size.width / 2} y1="0" x2=${size.width / 2} y2=${size.height} />
        </g></svg><i class="radar-sweep"></i>
      </div>
      <div class="radar-viewport" ref=${viewportRef} tabindex="0" role="region" aria-label=${t('房间雷达')}
      onWheel=${(e) => {
        const extra = e.target.closest('.radar-card__extra');
        if (extra && extra.scrollHeight > extra.clientHeight) return;
        e.preventDefault();
        setOrigin((prev) => ({ left: prev.left + e.deltaX, top: prev.top + e.deltaY }));
      }}
      onKeyDown=${(e) => {
        if (e.target !== e.currentTarget) return;
        const steps = { ArrowLeft: [-64, 0], ArrowRight: [64, 0], ArrowUp: [0, -64], ArrowDown: [0, 64] };
        if (e.key === 'Home') { e.preventDefault(); centerRadar(); }
        else if (steps[e.key]) { e.preventDefault(); setOrigin((prev) => ({ left: prev.left + steps[e.key][0], top: prev.top + steps[e.key][1] })); }
      }}
      onPointerDown=${(e) => {
        if (e.button !== 0 || e.target.closest('button, .radar-card')) return;
        const node = e.currentTarget;
        drag.current = { x: e.clientX, y: e.clientY, ...origin };
        node.setPointerCapture(e.pointerId); e.preventDefault();
      }} onPointerMove=${(e) => {
        if (!drag.current) return;
        setOrigin({ left: drag.current.left + drag.current.x - e.clientX, top: drag.current.top + drag.current.y - e.clientY });
      }} onPointerUp=${(e) => { drag.current = null; if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId); }}
      onPointerCancel=${() => { drag.current = null; }}>
      <div class="radar-pan-surface" aria-hidden="true"></div>
      <div class="radar-arena" style=${`width:${layout.width}px;height:${layout.height}px;transform:translate(${-origin.left}px,${-origin.top}px)`}>
        <svg class="radar-arena__svg" viewBox=${`0 0 ${layout.width} ${layout.height}`} aria-hidden="true" focusable="false">
          ${layout.cards.map((entry) => html`<polyline key=${entry.room.roomInstanceId} data-room-id=${entry.room.roomInstanceId} class=${`radar-lead${entry.expanded ? ' is-active' : ''}`} points=${entry.points} />`)}
        </svg>
        ${layout.entries.map(({ room, x, y }) => html`<button key=${room.roomInstanceId} type="button"
          ref=${(el) => { if (el) blipRefs.current.set(room.roomInstanceId, el); else blipRefs.current.delete(room.roomInstanceId); }}
          class=${`radar-blip is-${roomStatusMeta(room, t).key}${activeId === room.roomInstanceId ? ' is-active' : ''}${selectedId === room.roomInstanceId ? ' is-selected' : ''}`}
          style=${`left:${x}px;top:${y}px`} data-testid=${`radar-blip-${room.roomInstanceId}`} aria-label=${roomLabel(room)} aria-pressed=${selectedId === room.roomInstanceId ? 'true' : 'false'}
          onMouseEnter=${() => show(room.roomInstanceId)} onMouseLeave=${deferClose} onFocus=${(e) => { if (e.target.matches?.(':focus-visible')) revealRoom(room.roomInstanceId, true); show(room.roomInstanceId); }} onBlur=${deferClose}
          onClick=${() => onSelect(room.roomInstanceId)}><span class="radar-blip__halo"></span><span class="radar-blip__core"></span></button>`)}
        ${layout.cards.map(({ room, cardX, cardTop, cardWidth, scale, expanded, maxHeight }) => {
          const reason = room.unavailableReason === 'in_match' ? t('模拟已开始，当前仅支持观战') : room.unavailableReason === 'full' ? t('博士席位已满，可尝试观战') : '';
          return html`<section key=${`card-${room.roomInstanceId}`} class=${`radar-card${expanded ? ' is-expanded' : ''}${selectedId === room.roomInstanceId ? ' is-selected' : ''}`}
            style=${`left:${cardX}px;top:${cardTop}px;width:${cardWidth}px;--room-scale:${expanded ? 1 : scale};--card-max-height:${maxHeight}px;--d-color:${DIFFICULTY_COLORS[room.difficulty] || '#5df0c6'}`}
            data-testid=${`radar-card-${room.roomInstanceId}`} aria-label=${autoRoomName(room, t)}
            onMouseEnter=${() => show(room.roomInstanceId)} onMouseLeave=${deferClose}
            onFocusCapture=${(e) => { if (e.target.matches?.(':focus-visible')) revealRoom(room.roomInstanceId); show(room.roomInstanceId); }} onBlurCapture=${(e) => { if (!e.currentTarget.contains(e.relatedTarget)) deferClose(); }}>
            <button type="button" class="radar-card__summary" aria-label=${roomLabel(room)} aria-expanded=${expanded ? 'true' : 'false'} onClick=${() => onSelect(room.roomInstanceId)}>
              <span class="radar-card__identity"><${HostAvatar} key=${room.hostAvatar || room.hostName} src=${room.hostAvatar} name=${room.hostName} />
                <span><strong class="radar-card__name">${autoRoomName(room, t)}</strong><small>${versionLabel(room.version)}</small></span></span>
              <span class="radar-card__meta"><span>${DIFFICULTY_NAMES[room.difficulty] ? t(DIFFICULTY_NAMES[room.difficulty]) : room.difficulty}</span><b class="num">${roomOccupiedSeats(room)}<i> / ${room.maxSeats || 4}</i></b></span>
              <span class="radar-card__bottom"><${Status} room=${room} />${room.test ? html`<${TestMark} />` : html`<span class="num">${room.code}</span>`}</span>
            </button>
            ${expanded ? html`<button type="button" class="radar-icon-btn radar-card__close" aria-label=${t('关闭详情')} onClick=${() => { clearTimeout(closeTimer.current); setHoveredId(null); onSelect(null); }}><${Icon} name="close" /></button>
              <div class="radar-card__details"><div class="radar-card__extra"><div class="radar-card__stats"><span>${t('真人 {n}', { n: room.humans || 0 })}</span><span>${t('AI {n}', { n: room.bots || 0 })}</span><span>${t('空位 {n}', { n: room.openSeats || 0 })}</span>
                ${room.reservedSeats > 0 ? html`<span>${t('保留席位 {n}', { n: room.reservedSeats })}</span>` : null}
                <span>${t('观战 {s}/{m}', { s: room.spectators || 0, m: room.maxSpectators || MAX_SPECTATORS })}</span>${room.modded ? html`<span>${t('非官方插件')}</span>` : null}</div>
                ${reason ? html`<p class="radar-card__reason">${reason}</p>` : null}</div>
                <div class="radar-card__actions"><${Button} variant="primary" size="md" icon="users" disabled=${!online || !room.canJoin || !!busy} loading=${busy === 'join'} onClick=${() => onJoinRoom(room)} data-testid="radar-join-btn">${t('加入同盟')}<//>
                  <${Button} variant="secondary" size="md" icon="eye" disabled=${!online || !room.canSpectate || !!busy} loading=${busy === 'spectate'} title=${!room.canSpectate ? t('观战席已满') : t('以观战者身份进入')}
                    onClick=${() => onSpectateRoom(room)} data-testid="radar-spectate-btn">${room.canSpectate ? t('观战') : t('观战已满')}<//></div>
              </div>` : null}
          </section>`;
        })}
      </div></div>
      ${rooms.length === 0 ? html`<div class="radar-empty" role="status">${loading ? html`<${Spinner} size="md" /><p>${t('正在扫描当前服务器的公开同盟…')}</p>` : staleError && !directory
        ? html`<${Icon} name="warn" /><strong>${t('无法加载公开同盟，请重试')}</strong>` : !online ? html`<${Spinner} size="md" /><p>${t('正在连接服务器…')}</p>`
          : html`<${Icon} name="users" /><strong>${t('当前暂无公开同盟')}</strong><p>${t('你可以创建公开同盟，或输入密钥直接加入')}</p>`}</div>` : null}
      ${displaced ? html`<button type="button" class="radar-icon-btn radar-recenter" onClick=${centerRadar} aria-label=${t('返回雷达中心')} title=${t('返回雷达中心')}><${Icon} name="collapse" /></button>` : null}
    </div>
    <div class="radar-caption"><span class="radar-caption__signal"></span><span>${online ? t('自动扫描中') : t('正在连接服务器…')} · ${t('拖动雷达探索所有同盟')}</span>
      <button type="button" onClick=${onOpenGuide}><${Icon} name="book" />${t('玩法说明')}</button></div>
  </div>`;
}
