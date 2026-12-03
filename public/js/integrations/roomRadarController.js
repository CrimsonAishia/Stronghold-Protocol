// Public room radar state, polling, concurrent queuing, visibility refresh, and directory actions.

import { useEffect, useRef, useState } from '../../vendor/hooks.module.js';
import { ERR } from '../../../shared/constants.js';
import { t as defaultT } from '../../../shared/i18n.js';
import { net } from '../net.js';
import { toast as defaultToast, toastError as defaultToastError } from '../ui/toasts.js';

export const RADAR_POLL_INTERVAL_MS = 5000;

const INITIAL_RADAR_STATE = Object.freeze({
  directory: null,
  loading: false,
  refreshing: false,
  staleError: false,
  selectedId: null,
});

/**
 * Create a room radar polling & state controller (framework-agnostic for unit testing).
 * @param {object} [opts]
 */
export function createRoomRadarController({
  request = (type, fields) => net.request(type, fields),
  toast = defaultToast,
  toastError = defaultToastError,
  doc = typeof document !== 'undefined' ? document : null,
  setIntervalFn = typeof setInterval !== 'undefined' ? setInterval : null,
  clearIntervalFn = typeof clearInterval !== 'undefined' ? clearInterval : null,
  pollIntervalMs = RADAR_POLL_INTERVAL_MS,
  t = defaultT,
} = {}) {
  let state = { ...INITIAL_RADAR_STATE };
  let disposed = false;
  let active = false;
  let online = false;
  let inFlight = false;
  let queued = false;
  let pollTimer = null;
  let visSubscribed = false;
  const listeners = new Set();

  const setState = (patch) => {
    let changed = false;
    const next = { ...state };
    for (const [k, v] of Object.entries(patch)) {
      if (!Object.is(next[k], v)) {
        next[k] = v;
        changed = true;
      }
    }
    if (!changed) return;
    state = next;
    for (const fn of [...listeners]) {
      try { fn(state); } catch (err) { console.error('[radar] listener failed', err); }
    }
  };

  const isHidden = () => Boolean(doc && doc.hidden);

  const onVisibilityChange = () => {
    if (!disposed && active && online && !isHidden()) {
      void refresh({ resetSelectionOnMissing: true });
    }
  };

  const stopPolling = () => {
    if (pollTimer != null && clearIntervalFn) {
      clearIntervalFn(pollTimer);
      pollTimer = null;
    }
    if (visSubscribed && doc && typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('visibilitychange', onVisibilityChange);
      visSubscribed = false;
    }
  };

  const startPolling = () => {
    if (disposed || !active || !online) return;
    if (pollTimer == null && setIntervalFn) {
      pollTimer = setIntervalFn(() => {
        if (!disposed && active && online && !isHidden()) {
          void refresh({ resetSelectionOnMissing: true });
        }
      }, pollIntervalMs);
    }
    if (!visSubscribed && doc && typeof doc.addEventListener === 'function') {
      doc.addEventListener('visibilitychange', onVisibilityChange);
      visSubscribed = true;
    }
  };

  async function refresh({ manual = false, resetSelectionOnMissing = false } = {}) {
    if (disposed || !active || !online) return;
    if (inFlight) {
      queued = true;
      return;
    }
    inFlight = true;
    setState({
      ...(!state.directory ? { loading: true } : {}),
      ...(manual ? { refreshing: true } : {}),
    });
    try {
      const res = await request('room.list', { all: true });
      if (disposed || !active) return;
      let nextSelectedId = state.selectedId;
      if (nextSelectedId && !(res?.rooms || []).some((r) => r.roomInstanceId === nextSelectedId)) {
        nextSelectedId = null;
        if (resetSelectionOnMissing) {
          toast(t('所选房间已关闭或取消公开'), 'info');
        }
      }
      setState({
        directory: res,
        staleError: false,
        selectedId: nextSelectedId,
        loading: false,
        refreshing: false,
      });
    } catch (err) {
      if (disposed) return;
      setState({
        staleError: true,
        loading: false,
        refreshing: false,
      });
      if (manual) toastError(err);
    } finally {
      inFlight = false;
      if (!disposed) {
        setState({ loading: false, refreshing: false });
        if (queued && active && online) {
          queued = false;
          void refresh({ resetSelectionOnMissing: false });
        }
      }
    }
  }

  function setContext({ active: nextActive = false, online: nextOnline = false } = {}) {
    if (disposed) return;
    const a = Boolean(nextActive);
    const o = Boolean(nextOnline);
    const wasReady = active && online;
    active = a;
    online = o;
    if (!active) {
      queued = false;
      stopPolling();
      setState({ selectedId: null, staleError: false });
      return;
    }
    if (!online) {
      stopPolling();
      return;
    }
    startPolling();
    if (!wasReady) {
      void refresh({ resetSelectionOnMissing: false });
    }
  }

  function select(id) {
    if (disposed) return;
    setState({ selectedId: id ?? null });
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    queued = false;
    stopPolling();
    listeners.clear();
  }

  return {
    getState: () => state,
    subscribe,
    setContext,
    select,
    refresh,
    dispose,
  };
}

/**
 * Bind directory join/spectate actions with stale-room refresh on directory errors.
 * @param {{ run: Function, joinKnown: Function, refresh: Function, toast?: Function, t?: Function }} deps
 */
export function createDirectoryActions({
  run,
  joinKnown,
  refresh,
  toast = defaultToast,
  t = defaultT,
} = {}) {
  const joinDirectoryRoom = (room) => {
    if (!room?.code || !room?.roomInstanceId) return undefined;
    return run('join', () => joinKnown('room.join', room.code, {
      source: 'directory',
      roomInstanceId: room.roomInstanceId,
    }).catch((err) => {
      if (
        err?.code === ERR.ROOM_NOT_PUBLIC
        || err?.code === ERR.ROOM_NOT_FOUND
        || err?.code === ERR.ROOM_FULL
        || err?.code === ERR.IN_PROGRESS
      ) {
        refresh?.({ manual: true, resetSelectionOnMissing: false });
      }
      throw err;
    }));
  };

  const spectateDirectoryRoom = (room) => {
    if (!room?.code || !room?.roomInstanceId) return undefined;
    return run('spectate', () => joinKnown('room.spectate', room.code, {
      source: 'directory',
      roomInstanceId: room.roomInstanceId,
    }).catch((err) => {
      if (err?.code === ERR.ALREADY) {
        toast(t('你已经是该同盟的博士：先离开同盟，才能以观战身份进入'), 'warn');
        return;
      }
      if (err?.code === ERR.ROOM_NOT_PUBLIC || err?.code === ERR.ROOM_NOT_FOUND || err?.code === ERR.ROOM_FULL) {
        refresh?.({ manual: true, resetSelectionOnMissing: false });
      }
      throw err;
    }));
  };

  return { joinDirectoryRoom, spectateDirectoryRoom };
}

/**
 * Preact hook wrapping createRoomRadarController and directory actions.
 * @param {{ active: boolean, online: boolean, run: Function, joinKnown: Function }} opts
 */
export function useRoomRadar({ active, online, run, joinKnown }) {
  const controllerRef = useRef(null);
  if (!controllerRef.current) controllerRef.current = createRoomRadarController();
  const controller = controllerRef.current;

  const [state, setState] = useState(() => controller.getState());
  const runRef = useRef(run);
  runRef.current = run;
  const joinKnownRef = useRef(joinKnown);
  joinKnownRef.current = joinKnown;

  const actionsRef = useRef(null);
  if (!actionsRef.current) {
    actionsRef.current = createDirectoryActions({
      run: (kind, fn) => runRef.current(kind, fn),
      joinKnown: (...args) => joinKnownRef.current(...args),
      refresh: (opts) => controller.refresh(opts),
    });
  }

  useEffect(() => {
    const unsub = controller.subscribe(setState);
    setState(controller.getState());
    return () => {
      unsub();
      controller.dispose();
    };
  }, [controller]);

  useEffect(() => {
    controller.setContext({ active, online });
  }, [controller, active, online]);

  return {
    ...state,
    select: controller.select,
    refresh: controller.refresh,
    joinRoom: actionsRef.current.joinDirectoryRoom,
    spectateRoom: actionsRef.current.spectateDirectoryRoom,
  };
}
