// Sanitized public alliance summaries: full radar snapshots and legacy paginated queries.

import { MAX_SEATS, PHASE, ROOM_LIST_MAX_PAGE_SIZE, spectatorSeatLimit } from '../shared/constants.js';

/**
 * Derive directory status of a room.
 * @param {any} room
 * @returns {'waiting'|'playing'|'settling'}
 */
export function directoryStatusOf(room) {
  if (!room?.match) return 'waiting';
  const phase = room.match.phase;
  if (phase === PHASE.RESULT || phase === PHASE.SETTLE) return 'settling';
  return 'playing';
}

/**
 * Build a sanitized public summary for a single co-op room. Never includes tokens, IPs, chat, or private match data.
 * @param {any} room
 * @param {string} serverId
 */
export function buildRoomSummary(room, serverId) {
  let humans = 0;
  let bots = 0;
  let reservedSeats = 0;
  let occupied = 0;
  for (const s of room.seats) {
    if (!s || s.left) continue;
    occupied++;
    if (s.isBot) {
      bots++;
    } else {
      humans++;
      if (!s.connected) reservedSeats++;
    }
  }
  const openSeats = Math.max(0, MAX_SEATS - occupied);
  const spectators = Array.isArray(room.spectators) ? room.spectators.length : 0;
  const maxSpectators = spectatorSeatLimit(room.maxSpectators);
  const hostSeat = room.hostId ? room.seatOf(room.hostId) : null;
  const status = directoryStatusOf(room);
  const canJoin = !room.match && openSeats > 0;
  const canSpectate = spectators < maxSpectators;
  let unavailableReason = null;
  if (room.match) unavailableReason = 'in_match';
  else if (openSeats <= 0) unavailableReason = 'full';

  return {
    serverId,
    roomInstanceId: room.roomInstanceId,
    code: room.code,
    hostName: hostSeat?.name || '',
    hostAvatar: hostSeat?.avatarUrl || null,
    version: room.version,
    difficulty: room.difficulty,
    modeId: room.modeId || null,
    test: room.test === true,
    modded: room.modded === true,
    pluginsCount: Array.isArray(room.content?.plugins) ? room.content.plugins.length : 0,
    humans,
    bots,
    reservedSeats,
    openSeats,
    maxSeats: MAX_SEATS,
    spectators,
    maxSpectators,
    status,
    canJoin,
    canSpectate,
    unavailableReason,
  };
}

/**
 * Query public co-op rooms. `all` returns the complete radar snapshot; legacy queries stay bounded.
 * @param {Iterable<any>} rooms
 * @param {{ serverId: string, revision: number, now?: number }} meta
 * @param {{ all?: boolean, page?: number, pageSize?: number, query?: string, difficulty?: string, version?: string, status?: string, joinableOnly?: boolean }} [params]
 */
export function queryRoomDirectory(rooms, { serverId, revision, now = Date.now() }, params = {}) {
  let pageSize = Math.max(1, Math.min(ROOM_LIST_MAX_PAGE_SIZE, Number.isInteger(params.pageSize) ? params.pageSize : 6));
  const query = typeof params.query === 'string' ? params.query.trim().toLowerCase() : '';
  const difficulty = typeof params.difficulty === 'string' ? params.difficulty : null;
  const version = typeof params.version === 'string' ? params.version : null;
  const statusFilter = typeof params.status === 'string' ? params.status : null;
  const joinableOnly = params.joinableOnly === true;

  const list = [];
  for (const room of rooms) {
    if (!room || room.disposed || room.mode !== 'coop' || room.isPublic !== true) continue;
    const summary = buildRoomSummary(room, serverId);
    if (difficulty && summary.difficulty !== difficulty) continue;
    if (version && summary.version !== version) continue;
    if (statusFilter && summary.status !== statusFilter) continue;
    if (joinableOnly && !summary.canJoin) continue;
    if (query) {
      const codeMatch = summary.code.toLowerCase().includes(query);
      const hostMatch = summary.hostName.toLowerCase().includes(query);
      if (!codeMatch && !hostMatch) continue;
    }
    list.push({ room, summary });
  }

  list.sort((a, b) => {
    if (a.summary.canJoin !== b.summary.canJoin) return a.summary.canJoin ? -1 : 1;
    const rankA = a.summary.status === 'waiting' ? 0 : a.summary.status === 'playing' ? 1 : 2;
    const rankB = b.summary.status === 'waiting' ? 0 : b.summary.status === 'playing' ? 1 : 2;
    if (rankA !== rankB) return rankA - rankB;
    if (a.room.createdAt !== b.room.createdAt) return b.room.createdAt - a.room.createdAt;
    return a.summary.roomInstanceId.localeCompare(b.summary.roomInstanceId);
  });

  const total = list.length;
  if (params.all === true) pageSize = Math.max(1, total);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const requestedPage = Number.isInteger(params.page) && params.page >= 1 ? params.page : 1;
  const page = params.all === true ? 1 : Math.min(requestedPage, totalPages);
  const start = (page - 1) * pageSize;
  const items = list.slice(start, start + pageSize).map((x) => x.summary);

  return {
    revision,
    total,
    page,
    pageSize,
    totalPages,
    hasMore: page < totalPages,
    generatedAt: now,
    rooms: items,
  };
}
