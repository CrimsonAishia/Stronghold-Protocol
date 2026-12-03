// Additive platform protocol declarations, composed with the upstream catalogue without mutating it.
import { DIFFICULTIES, ROOM_LIST_MAX_PAGE_SIZE } from '../constants.js';
import { isAvatarUrl } from '../avatar.js';

export const PLATFORM_S2C = Object.freeze(['room.listResult', 'room.inviteReceived', 'room.inviteUpdated', 'm.chat', 'm.chat.history']);

export function withPlatformProtocol(base, { isInt, isStr, isBool, isId, isVersionId }) {
  const extend = (type, fields) => {
    if (!Object.hasOwn(base, type)) throw new Error(`Missing upstream protocol ${type}`);
    for (const field of Object.keys(fields)) {
      if (Object.hasOwn(base[type], field)) throw new Error(`Platform protocol overlaps upstream ${type}.${field}`);
    }
    return { ...base[type], ...fields, $optional: [...(base[type].$optional || []), ...Object.keys(fields)] };
  };
  const directoryFields = () => ({ source: (v) => v === 'directory' || v === 'code' || v === 'invite', roomInstanceId: isId });
  const messages = {
    'room.setPublic': { public: isBool },
    'room.list': {
      all: isBool,
      page: (v) => isInt(v, 1, 1000),
      pageSize: (v) => isInt(v, 1, ROOM_LIST_MAX_PAGE_SIZE),
      query: (v) => isStr(v, 64),
      difficulty: (v) => DIFFICULTIES.includes(v),
      version: isVersionId,
      status: (v) => v === 'waiting' || v === 'playing' || v === 'settling',
      joinableOnly: isBool,
      $optional: ['all', 'page', 'pageSize', 'query', 'difficulty', 'version', 'status', 'joinableOnly'],
    },
    'room.invite': { targetAccountId: isId, requestId: isId },
    'room.inviteRespond': { inviteId: isId, accept: isBool, testAck: (v) => v === true, $optional: ['testAck'] },
    'room.chat': { text: (v) => typeof v === 'string' && v.length <= 200 && v.trim().length > 0, chatId: (v) => typeof v === 'string' && /^[a-f0-9]{32}$/.test(v), $optional: ['chatId'] },
    'room.chatHistory': {},
  };
  for (const type of Object.keys(messages)) {
    if (Object.hasOwn(base, type)) throw new Error(`Platform protocol overlaps upstream ${type}`);
  }
  return {
    ...base,
    hello: extend('hello', {
      guest: isBool, bakaboxLoggedIn: isBool, avatarUrl: isAvatarUrl,
      authTicket: (v) => v == null || isStr(v, 4096),
      accountId: (v) => v == null || isId(v),
    }),
    'room.create': extend('room.create', { public: isBool }),
    'room.join': extend('room.join', directoryFields()),
    'room.spectate': extend('room.spectate', directoryFields()),
    ...messages,
  };
}
