// Public alliance radar: unlimited stable room bindings and a shared pixel coordinate space.

/** Keep every room on its existing slot across status/order refreshes; reuse vacated slots. */
export function reconcileRoomBindings(prevBindings, rooms) {
  const bindings = new Map();
  const used = new Set();
  const pending = [];
  for (const room of rooms || []) {
    const id = room?.roomInstanceId;
    if (!id || bindings.has(id)) continue;
    const slot = prevBindings?.get(id);
    if (Number.isInteger(slot) && slot >= 0 && !used.has(slot)) {
      bindings.set(id, slot);
      used.add(slot);
    } else {
      pending.push(room);
    }
  }
  let free = 0;
  for (const room of pending) {
    if (bindings.has(room.roomInstanceId)) continue;
    while (used.has(free)) free++;
    bindings.set(room.roomInstanceId, free);
    used.add(free);
  }
  return bindings;
}

/** Stable visual variation: status polling must never shuffle the constellation. */
function roomHash(id) {
  let hash = 2166136261;
  for (const char of id) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return hash >>> 0;
}

/** Every signal has a permanent compact card. Active cards expand inside the visible map. */
export function layoutRadar(rooms, bindings, { width = 760, height = 440, left = 0, top = 0 } = {}, activeId = null) {
  const columns = Math.max(1, Math.floor(width / 250));
  const cellWidth = Math.max(250, width / columns);
  let highest = -1;
  for (const slot of bindings.values()) highest = Math.max(highest, slot);
  const rows = Math.max(1, Math.ceil((highest + 1) / columns));
  const worldWidth = Math.max(width, columns * cellWidth);
  const worldHeight = Math.max(height, 280, rows * 126 + 48);
  const offsetY = (worldHeight - rows * 126) / 2;
  const entries = [];
  const cards = [];
  for (const room of rooms || []) {
    const index = bindings.get(room.roomInstanceId);
    if (!Number.isInteger(index)) continue;
    const hash = roomHash(room.roomInstanceId);
    const scale = .78 + (hash % 23) / 100;
    const compactWidth = 150 + ((hash >>> 8) % 35);
    const onRight = (hash & 1) === 0;
    const groupLeft = (index % columns) * cellWidth + (cellWidth - compactWidth - 60) / 2;
    const x = onRight ? groupLeft + 22 : groupLeft + compactWidth + 38;
    const y = offsetY + Math.floor(index / columns) * 126 + 63 + ((hash >>> 16) % 13) - 6;
    const compactX = onRight ? x + 30 : groupLeft;
    const compactTop = y - 44;
    const expanded = room.roomInstanceId === activeId;
    const cardWidth = expanded ? Math.min(288, width - 20) : compactWidth;
    const cardX = expanded ? Math.max(left + 10, Math.min(compactX, left + width - cardWidth - 10)) : compactX;
    const cardTop = expanded ? Math.max(top + 10, Math.min(compactTop, top + height - Math.min(246, height - 20) - 10)) : compactTop;
    const edge = x < cardX ? cardX : cardX + cardWidth;
    const leadY = expanded ? cardTop + 38 : y;
    entries.push({ room, index, x, y });
    cards.push({ room, index, x, y, scale, cardX, cardTop, cardWidth, expanded,
      maxHeight: Math.max(120, height - 20),
      points: `${x},${y} ${x < cardX ? edge - 12 : edge + 12},${leadY} ${edge},${leadY}` });
  }
  return { width: worldWidth, height: worldHeight, cx: worldWidth / 2, cy: worldHeight / 2, entries, cards };
}

/** Compute localized auto room name. */
export function autoRoomName(room, t) {
  const host = typeof room?.hostName === 'string' && room.hostName.trim() ? room.hostName.trim() : t('博士');
  return t('{name}的同盟', { name: host });
}

/** Status is always expressed with text and an icon as well as color. */
export function roomStatusMeta(room, t) {
  if (room?.status === 'settling') return { key: 'settling', label: t('结算中'), icon: 'hourglass' };
  if (room?.status === 'playing') return { key: 'playing', label: t('模拟中'), icon: 'play' };
  if (room?.canJoin) return { key: 'joinable', label: t('可加入'), icon: 'check' };
  if (room?.unavailableReason === 'full' || (room?.openSeats ?? 0) <= 0) return { key: 'full', label: t('已满员'), icon: 'users' };
  return { key: 'unavailable', label: t('暂不可用'), icon: 'warn' };
}

/** AI and reserved disconnected seats are occupied seats, not openings. */
export function roomOccupiedSeats(room) {
  if (!room) return 0;
  return Math.max(0, (room.maxSeats || 4) - (room.openSeats ?? 0));
}
