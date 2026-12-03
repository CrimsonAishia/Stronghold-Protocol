// Explicit multi-part asset download & verification for release distribution.
// Downloads segmented ZIP parts from Gitee Release (or configured CDN/mirror), verifies SHA-256,
// and streams them into Cache Storage via assetPack.js before unlocking lobby entrance.

import { APP_VERSION } from '../../shared/constants.js';
import { assetCdnOrigin, cdnAssetPath } from './assetCdn.js';
import {
  IMPORTED_ASSET_CACHE,
  releaseAssetCache,
  setActiveAssetVersion,
  listImportedPaths,
  ensureImportedAssetWorker,
  onAssetCacheInvalidated,
  notifyAssetCacheInvalidated,
} from './assetCache.js';
import { createAssetImport, importReleaseAssetPart, crc32 } from './assetPack.js';

export const GITEE_RELEASE_BASE = 'https://gitee.com/CrimsonAishia/stronghold-protocol/releases/download';
export const INSTALL_CREDENTIAL_SCHEMA = 1;
export const DEFAULT_CHECK_SLOW_MS = 12000;
export const DEFAULT_CHECK_BUDGET_MS = 75000;
export const DEFAULT_HOSTED_POLL_MS = 1500;
export const DEFAULT_CACHE_READ_TIMEOUT_MS = 4000;

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const HASHED_ASSET_SEGMENT_RE = /\/~[0-9a-f]{16}(?:\/|$)/i;

export function hasContentHashUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const parsed = new URL(rawUrl, 'https://placeholder.invalid');
    const sha = parsed.searchParams.get('sha256');
    if (sha && SHA256_HEX_RE.test(sha)) return true;
    return HASHED_ASSET_SEGMENT_RE.test(parsed.pathname);
  } catch {
    return false;
  }
}

export function withPartSha256Url(rawUrl, sha256) {
  if (typeof rawUrl !== 'string' || !rawUrl) return rawUrl;
  if (typeof sha256 !== 'string' || !SHA256_HEX_RE.test(sha256)) return rawUrl;
  try {
    const isAbsolute = /^[a-z][a-z0-9+.-]*:\/\//i.test(rawUrl);
    const parsed = new URL(rawUrl, 'https://placeholder.invalid');
    parsed.searchParams.set('sha256', sha256.toLowerCase());
    return isAbsolute ? parsed.toString() : `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return rawUrl;
  }
}

const nowMs = () => (typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now());

export function defaultManifestUrl(version = APP_VERSION) {
  return `${GITEE_RELEASE_BASE}/assets-v${version}/manifest.json`;
}

export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1048576).toFixed(1) + ' MB';
}

export function formatDuration(seconds) {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return '计算中…';
  if (seconds < 60) return `还需约 ${Math.round(seconds)} 秒`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return `还需约 ${mins} 分 ${secs} 秒`;
}

export function toHex(buffer) {
  const bytes = new Uint8Array(buffer);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

const memoryStorage = new Map();
function getStorage(custom) {
  if (custom) {
    return {
      getItem: (k) => custom.getItem?.(k) ?? null,
      setItem: (k, v) => custom.setItem?.(k, v),
      removeItem: (k) => (custom.removeItem ? custom.removeItem(k) : custom.setItem?.(k, '')),
    };
  }
  try {
    if (typeof globalThis.localStorage !== 'undefined' && globalThis.localStorage) return globalThis.localStorage;
  } catch { /* fallback */ }
  return {
    getItem: (k) => memoryStorage.get(k) ?? null,
    setItem: (k, v) => memoryStorage.set(k, String(v)),
    removeItem: (k) => memoryStorage.delete(k),
  };
}

export const CORE_SELF_HOSTED_PROBES = [
  '/data/assets.json',
  '/assets/ui/icon.png',
  '/assets/ui/entry/bkg_01.png',
  '/assets/audio/sound_fx/p_skill_default.wav',
  '/assets/ui/prepareBkg/img_screen_line_repeat.png',
  '/assets/char/avatar/char_002_amiya.png',
  '/assets/char/portrait/char_002_amiya_1.png',
  '/assets/spine/op/char_002_amiya/front/char_002_amiya.skel',
  '/assets/spine/op/char_002_amiya/front/char_002_amiya.atlas',
  '/assets/spine/op/char_002_amiya/front/char_002_amiya.png',
  '/assets/audio/music/m_bat_base01.mp3',
];

export function collectManifestAssetPaths(manifest) {
  const paths = new Set();
  if (!manifest || typeof manifest !== 'object') return [];

  const visit = (val) => {
    if (typeof val === 'string' && cdnAssetPath(val)) {
      paths.add(val);
    } else if (val && typeof val === 'object') {
      if (Array.isArray(val)) {
        for (const item of val) visit(item);
      } else {
        for (const key of Object.keys(val)) visit(val[key]);
      }
    }
  };

  visit(manifest);
  return [...paths];
}

/** @template T @param {(signal: AbortSignal) => Promise<T>} read */
async function runWithDeadline(read, timeoutMs, signal = /** @type {AbortSignal | undefined} */ (undefined)) {
  if (signal?.aborted) return { ok: false, reason: 'aborted', error: null };
  if (!(timeoutMs > 0)) return { ok: false, reason: 'timeout', error: null };
  const controller = new AbortController();
  let timer;
  let settled = false;
  let outcome = null;
  let resolveDeadline;
  const deadline = new Promise((resolve) => { resolveDeadline = resolve; });
  const finishDeadline = (reason) => {
    if (settled) return;
    settled = true;
    outcome = reason;
    controller.abort();
    resolveDeadline({ ok: false, reason, error: null });
  };
  const onParentAbort = () => finishDeadline('aborted');
  timer = setTimeout(() => finishDeadline('timeout'), timeoutMs);
  signal?.addEventListener('abort', onParentAbort, { once: true });
  try {
    const task = Promise.resolve().then(() => read(controller.signal)).then(
      (value) => {
        if (settled) return { ok: false, reason: outcome || 'timeout', error: null };
        settled = true;
        return { ok: true, value };
      },
      (error) => {
        if (settled) return { ok: false, reason: outcome || 'timeout', error };
        settled = true;
        if (error?.name === 'AbortError' && signal?.aborted) return { ok: false, reason: 'aborted', error };
        return { ok: false, reason: 'error', error };
      },
    );
    return await Promise.race([task, deadline]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onParentAbort);
  }
}

/** @template T @param {(signal: AbortSignal) => Promise<T>} read */
async function readWithDeadline(read, timeoutMs, signal = /** @type {AbortSignal | undefined} */ (undefined)) {
  const res = await runWithDeadline(read, timeoutMs, signal);
  return res.ok ? res.value : null;
}

const isTransientStatus = (status) => status === 408 || status === 429 || (status >= 500 && status <= 599);

function sleepSignal(ms, signal) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    let timer;
    const onAbort = () => { clearTimeout(timer); resolve(); };
    timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

async function fetchWithTransientRetry(doFetch, url, opts, timeoutMs, signal, { retries = 1 } = {}) {
  let attempt = 0;
  let lastRes = null;
  while (attempt <= retries) {
    if (signal?.aborted) return { ok: false, reason: 'aborted', error: null };
    const step = await runWithDeadline(async (reqSignal) => {
      const response = await doFetch(url, { ...opts, signal: reqSignal });
      return response;
    }, timeoutMs, signal);
    if (step.ok && step.value) {
      const status = step.value.status;
      if (!isTransientStatus(status) || attempt >= retries) {
        return step;
      }
      lastRes = step;
    } else if (step.reason === 'aborted' || step.reason === 'timeout' || attempt >= retries) {
      return step;
    } else {
      lastRes = step;
    }
    attempt++;
    await sleepSignal(Math.min(350 * attempt, Math.max(50, timeoutMs - 50)), signal);
  }
  return lastRes || { ok: false, reason: 'error', error: null };
}

function manifestRevision(doFetch, signal, timeoutMs = 1500) {
  return readWithDeadline(async (requestSignal) => {
    const response = await doFetch('/data/assets.json', { method: 'HEAD', cache: 'no-cache', signal: requestSignal });
    return response?.ok && !/text\/html/i.test(response.headers?.get?.('content-type') || '')
      ? response.headers?.get?.('etag') || null : null;
  }, timeoutMs, signal);
}

/** Check whether local asset parts are already complete. */
export async function checkAssetReadiness({
  version = APP_VERSION,
  fetch: doFetch = (...args) => globalThis.fetch(...args),
  caches: cachesApi = globalThis.caches,
  storage: customStorage,
  onProgress,
  onStage,
  signal,
  onHostedVerified,
  hostedTimeoutMs = 5000,
  deadlineAt,
  pollIntervalMs = DEFAULT_HOSTED_POLL_MS,
} = {}) {
  setActiveAssetVersion(version);
  const store = getStorage(customStorage);
  const key = `sp_assets_ready_v${version}`;
  const remaining = () => (Number.isFinite(deadlineAt) ? Math.max(0, deadlineAt - Date.now()) : Infinity);
  const capMs = (ms) => Math.max(1, Math.min(ms, remaining()));

  const verifyWorker = async () => {
    if (globalThis.navigator?.serviceWorker) {
      const swRes = await ensureImportedAssetWorker();
      if (!swRes?.ok) {
        store.removeItem(key);
        return false;
      }
    }
    return true;
  };

  if (store.getItem(key) === '1') {
    if (!(await verifyWorker())) {
      return { ready: false, reason: 'uncontrolled', errorCode: 'worker_uncontrolled', errorStage: 'worker' };
    }
    return { ready: true, reason: 'storage' };
  }
  try {
    const paths = await listImportedPaths(cachesApi);
    if (paths && paths.size >= 1000) {
      if (!(await verifyWorker())) {
        return { ready: false, reason: 'uncontrolled', errorCode: 'worker_uncontrolled', errorStage: 'worker' };
      }
      store.setItem(key, '1');
      return { ready: true, reason: 'imported_cache' };
    }
  } catch { /* ignore */ }

  try {
    if (!assetCdnOrigin()) {
      onStage?.('server');
      let lastHostedStatus = null;
      let hostedTimedOut = false;
      let hostedNetError = false;
      let hostedWaitEnded = false;
      while (!hostedWaitEnded) {
        if (signal?.aborted) return { ready: false, reason: 'unavailable', errorCode: 'aborted', errorStage: 'server' };
        const reqBudget = capMs(hostedTimeoutMs);
        if (Number.isFinite(deadlineAt) && remaining() <= 0) {
          hostedTimedOut = true;
          break;
        }
        const hostedStep = await runWithDeadline(async (requestSignal) => {
          const response = await doFetch('/api/asset-part/hosted', { cache: 'no-store', signal: requestSignal });
          if (!response) return { kind: 'net_error' };
          if (!response.ok) return { kind: 'http_error', status: response.status };
          const data = await response.json().catch(() => null);
          return { kind: 'json', data };
        }, reqBudget, signal);

        if (!hostedStep.ok) {
          if (hostedStep.reason === 'aborted') return { ready: false, reason: 'unavailable', errorCode: 'aborted', errorStage: 'server' };
          if (hostedStep.reason === 'timeout') hostedTimedOut = true;
          else hostedNetError = true;
          hostedWaitEnded = true;
          break;
        }
        const payload = hostedStep.value;
        if (payload?.kind !== 'json' || !payload.data) {
          hostedWaitEnded = true;
          break;
        }
        const hosted = payload.data;
        if (hosted.complete === true) {
          if (onHostedVerified) {
            if (hosted.manifests && typeof hosted.manifests === 'object') {
              if (!signal?.aborted) {
                onHostedVerified({
                  revision: hosted.manifests.assets || null,
                  manifests: hosted.manifests,
                  generation: hosted.generation ?? null,
                });
              }
            } else {
              onStage?.('manifest');
              const revision = await manifestRevision(doFetch, signal, capMs(1500));
              if (!signal?.aborted) onHostedVerified(revision);
            }
          }
          return { ready: true, reason: 'self_hosted' };
        }
        if (hosted.status === 'building' || hosted.status === 'unconfirmed') {
          lastHostedStatus = hosted.status;
          onStage?.(hosted.status === 'building' ? 'server_building' : 'server');
          const rem = remaining();
          if (Number.isFinite(deadlineAt) && rem <= 20) {
            hostedTimedOut = true;
            break;
          }
          const waitDuration = Math.min(Math.max(1, Number(hosted.retryAfterMs) || pollIntervalMs), Math.max(1, rem - 5));
          await sleepSignal(waitDuration, signal);
          continue;
        }
        if (hosted.complete === false) return { ready: false, reason: 'missing', errorCode: 'cache_missing', errorStage: 'server' };
        hostedWaitEnded = true;
      }

      if ((lastHostedStatus === 'building' || lastHostedStatus === 'unconfirmed') && hostedTimedOut) {
        return {
          ready: false,
          reason: 'unavailable',
          errorCode: lastHostedStatus === 'building' ? 'server_index_building' : 'timeout',
          errorStage: 'server',
        };
      }
      if (hostedNetError && Number.isFinite(deadlineAt) && remaining() <= 0) {
        return { ready: false, reason: 'unavailable', errorCode: 'network_unavailable', errorStage: 'server' };
      }
    }
    onStage?.('manifest');
    const loadedStep = await fetchWithTransientRetry(
      doFetch,
      '/data/assets.json',
      { cache: 'no-cache' },
      capMs(5000),
      signal,
      { retries: 1 },
    );
    if (!loadedStep.ok) {
      if (signal) {
        return {
          ready: false,
          reason: 'unavailable',
          errorCode: loadedStep.reason === 'timeout' ? 'timeout' : 'network_unavailable',
          errorStage: 'manifest',
        };
      }
      return { ready: false, reason: 'missing' };
    }
    const resp = loadedStep.value;
    let manifest = null;
    let revision = null;
    if (resp?.ok && !/text\/html/i.test(resp.headers?.get?.('content-type') || '')) {
      manifest = await resp.json().catch(() => null);
      revision = resp.headers?.get?.('etag') || null;
    }
    if (!manifest) return { ready: false, reason: 'missing' };
    const paths = collectManifestAssetPaths(manifest);
    const charCount = manifest?.chars ? Object.keys(manifest.chars).length : 0;
    if (paths.length < 10 || (charCount > 0 && charCount < 5)) {
      return { ready: false, reason: 'missing' };
    }
    let next = 0;
    let checked = 0;
    onProgress?.(checked, paths.length);
    let missing = false;
    const controller = new AbortController();
    let finishMissing;
    const missingResult = new Promise((resolve) => { finishMissing = resolve; });
    const markMissing = () => {
      if (!missing) {
        missing = true;
        controller.abort();
        finishMissing();
      }
    };
    if (signal?.aborted) markMissing();
    else signal?.addEventListener('abort', markMissing, { once: true });
    let probeTimedOut = false;
    const stopWaiting = () => { probeTimedOut = true; markMissing(); };
    let timeout = setTimeout(stopWaiting, capMs(5000));
    const probeAssets = async () => {
      while (!missing && next < paths.length) {
        const url = paths[next++];
        try {
          let probe = await doFetch(url, { method: 'HEAD', cache: 'no-cache', signal: controller.signal });
          if (probe?.status === 405) probe = await doFetch(url, { method: 'GET', cache: 'no-cache', signal: controller.signal });
          const available = probe?.status === 200 && !/text\/html/i.test(probe.headers?.get?.('content-type') || '');
          if (probe?.body?.cancel) await probe.body.cancel().catch(() => {});
          if (!available) {
            markMissing();
          } else {
            checked++;
            if (checked === paths.length || checked % 50 === 0) onProgress?.(checked, paths.length);
            clearTimeout(timeout);
            if (!missing) timeout = setTimeout(stopWaiting, capMs(5000));
          }
        } catch {
          markMissing();
        }
      }
    };
    try {
      await Promise.race([Promise.all(Array.from({ length: Math.min(16, paths.length) }, probeAssets)), missingResult]);
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', markMissing);
    }
    if (!missing) {
      onHostedVerified?.(revision);
      store.setItem(key, '1');
      return { ready: true, reason: 'self_hosted' };
    }
    if (probeTimedOut && signal) {
      return { ready: false, reason: 'unavailable', errorCode: 'timeout', errorStage: 'server' };
    }
  } catch { /* A failed manifest or probe cannot confirm completeness. */ }
  return { ready: false, reason: 'missing' };
}

/**
 * Multi-part asset downloader state machine with throughput monitoring and SHA-256 verification.
 * @param {object} [options]
 * @param {number} [options.maxStagedBytes] In-memory ZIP residency byte budget (active downloads, unstaged fallback queue, and active import). Persisted staged ZIPs in Cache Storage release their memory reservation immediately.
 */
export function createAssetPartDownloader({
  version = APP_VERSION,
  manifestUrl,
  fetch: doFetch = (...args) => globalThis.fetch(...args),
  caches: cachesApi = globalThis.caches,
  storage: customStorage,
  importer,
  checkSlowMs = DEFAULT_CHECK_SLOW_MS,
  checkBudgetMs = DEFAULT_CHECK_BUDGET_MS,
  hostedPollMs = DEFAULT_HOSTED_POLL_MS,
  cacheReadTimeoutMs = DEFAULT_CACHE_READ_TIMEOUT_MS,
  maxStagedBytes,
  lowMemory = false,
  backgroundVerify = true,
  autoUpdate = true,
  onEvent,
} = {}) {
  setActiveAssetVersion(version);
  const store = getStorage(customStorage);
  const readyKey = `sp_assets_ready_v${version}`;
  const hostedKey = `sp_hosted_assets_ready_v${version}:${assetCdnOrigin() || ''}`;
  const serverPathsKey = `${hostedKey}:part-dependencies`;
  const credentialKey = `sp_asset_credential_v${version}`;
  const saveHostedRevision = (revision) => {
    if (!revision) store.removeItem(hostedKey);
    else if (typeof revision === 'string') store.setItem(hostedKey, revision);
    else store.setItem(hostedKey, JSON.stringify(revision));
  };
  const readSavedHostedRevision = () => {
    const raw = store.getItem(hostedKey);
    if (!raw) return null;
    if (raw.startsWith('{')) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed;
      } catch { /* fallback to string */ }
    }
    return { revision: raw, manifests: null };
  };
  const partsKey = `sp_finished_parts_v${version}`;
  const recordsUrl = `/sp-asset-parts-${encodeURIComponent(version)}.json`;
  const reinstallRecordsUrl = `/sp-asset-parts-reinstall-${encodeURIComponent(version)}.json`;
  const credentialUrl = `/sp-asset-credential-${encodeURIComponent(version)}.json`;
  const stagingUrl = (part, reinstall = false) => `/sp-asset-part-${reinstall ? 'reinstall-' : ''}${encodeURIComponent(version)}-${encodeURIComponent(part.id)}-${part.sha256.toLowerCase()}.zip`;

  async function computeSha256(data) {
    if (globalThis.crypto?.subtle?.digest) {
      const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
      return toHex(digest);
    }
    throw new Error('浏览器不支持素材校验');
  }

  async function computePartsIdentity(parts) {
    const text = (parts || []).map((p) => `${p.id}:${String(p.sha256 || '').toLowerCase()}`).join('\n');
    const bytes = new TextEncoder().encode(text);
    try {
      if (globalThis.crypto?.subtle?.digest) return await computeSha256(bytes);
    } catch { /* fallback */ }
    return text;
  }

  const isValidReleaseManifest = (data) => !!(
    data && (!data.version || data.version === version) && Array.isArray(data.parts) && data.parts.length > 0 &&
    data.parts.every((part) => part && typeof part.id === 'string' && part.id &&
      typeof part.url === 'string' && part.url && /^[a-f0-9]{64}$/i.test(part.sha256) &&
      Number.isFinite(part.bytes) && part.bytes > 0) &&
    new Set(data.parts.map((part) => part.id)).size === data.parts.length
  );

  const isValidAssetsManifestDoc = (doc) => !!(
    doc && typeof doc === 'object' && !Array.isArray(doc) &&
    (doc.chars || doc.ui || doc.files || doc.audio || doc.fonts)
  );

  async function readRecords() {
    if (!cachesApi?.open) return null;
    const cache = await cachesApi.open(IMPORTED_ASSET_CACHE);
    const response = await cache.match(recordsUrl);
    if (!response) return {};
    try {
      const records = await response.json();
      return records && typeof records === 'object' && !Array.isArray(records) ? records : {};
    } catch {
      return {};
    }
  }

  async function writeRecords(records) {
    const cache = await cachesApi.open(IMPORTED_ASSET_CACHE);
    await cache.put(recordsUrl, new Response(JSON.stringify(records), { headers: { 'Content-Type': 'application/json' } }));
  }

  async function readCredential() {
    if (!cachesApi?.open) return null;
    try {
      const cache = await cachesApi.open(IMPORTED_ASSET_CACHE);
      const response = await cache.match(credentialUrl);
      if (!response) return null;
      const cred = await response.json();
      return cred && typeof cred === 'object' && !Array.isArray(cred) ? cred : null;
    } catch {
      return null;
    }
  }

  async function writeCredential(cred) {
    if (!cachesApi?.open) return;
    try {
      const cache = await cachesApi.open(IMPORTED_ASSET_CACHE);
      if (cache?.put) {
        await cache.put(credentialUrl, new Response(JSON.stringify(cred), { headers: { 'Content-Type': 'application/json' } }));
      }
      store.setItem(credentialKey, JSON.stringify({
        schemaVersion: cred.schemaVersion,
        appVersion: cred.appVersion,
        partsIdentity: cred.partsIdentity,
        generation: cred.generation,
      }));
    } catch { /* ignore */ }
  }

  async function clearCredential() {
    store.removeItem(credentialKey);
    if (!cachesApi?.open) return;
    try {
      const cache = await cachesApi.open(IMPORTED_ASSET_CACHE);
      await cache?.delete?.(credentialUrl);
    } catch { /* ignore */ }
  }

  function isValidCredential(cred, records) {
    if (!cred || typeof cred !== 'object') return false;
    if (cred.schemaVersion !== INSTALL_CREDENTIAL_SCHEMA) return false;
    if (cred.appVersion !== version) return false;
    if (cred.caches?.imported !== IMPORTED_ASSET_CACHE) return false;
    if (cred.caches?.release !== releaseAssetCache(version)) return false;
    if (!Number.isInteger(cred.generation) || cred.generation < 1) return false;
    if (!Array.isArray(cred.parts) || !cred.parts.length) return false;
    if (!Array.isArray(records?.__parts) || records.__parts.length !== cred.parts.length) return false;
    for (let i = 0; i < cred.parts.length; i++) {
      const cp = cred.parts[i];
      const rp = records.__parts[i];
      if (!cp || !rp || cp.id !== rp.id || cp.sha256 !== rp.sha256) return false;
      const rec = records[rp.id];
      if (!rec || rec.sha256 !== rp.sha256 || !Array.isArray(rec.paths) || !Array.isArray(rec.serverPaths)) return false;
      const releasePaths = Array.isArray(rec.releasePaths) ? rec.releasePaths : [];
      if (!rec.paths.length && !releasePaths.length && !rec.serverPaths.length) return false;
    }
    return true;
  }

  async function readReinstallRecords() {
    if (!cachesApi?.open) return null;
    try {
      const cache = await cachesApi.open(IMPORTED_ASSET_CACHE);
      const response = await cache.match(reinstallRecordsUrl);
      if (!response) return null;
      const records = await response.json();
      return records && typeof records === 'object' && !Array.isArray(records) ? records : null;
    } catch {
      return null;
    }
  }

  async function writeReinstallRecords(records) {
    if (!cachesApi?.open) return;
    try {
      const cache = await cachesApi.open(IMPORTED_ASSET_CACHE);
      await cache.put(reinstallRecordsUrl, new Response(JSON.stringify(records), { headers: { 'Content-Type': 'application/json' } }));
    } catch { /* ignore */ }
  }

  async function clearReinstallRecords() {
    if (!cachesApi?.open) return;
    try {
      const cache = await cachesApi.open(IMPORTED_ASSET_CACHE);
      await cache.delete(reinstallRecordsUrl);
    } catch { /* ignore */ }
  }

  function isValidPng(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length < 45) {
      console.log('DEBUG isValidPng fail: too short', bytes.length);
      return false;
    }
    const pngSig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    for (let i = 0; i < 8; i++) {
      if (bytes[i] !== pngSig[i]) {
        console.log('DEBUG isValidPng fail: bad sig at', i);
        return false;
      }
    }
    let offset = 8;
    let hasIhdr = false;
    let hasIend = false;

    while (offset + 8 <= bytes.length) {
      const length = ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
      const typeOffset = offset + 4;
      const dataOffset = offset + 8;
      const nextOffset = dataOffset + length + 4;
      if (nextOffset > bytes.length) {
        console.log('DEBUG isValidPng fail: nextOffset > bytes.length', nextOffset, bytes.length);
        return false;
      }
      const type = String.fromCharCode(bytes[typeOffset], bytes[typeOffset + 1], bytes[typeOffset + 2], bytes[typeOffset + 3]);
      if (!hasIhdr) {
        if (type !== 'IHDR' || length < 13) {
          console.log('DEBUG isValidPng fail: not IHDR', type, length);
          return false;
        }
        hasIhdr = true;
      }
      if (type === 'IEND') {
        hasIend = true;
        if (length !== 0 || nextOffset !== bytes.length) {
          console.log('DEBUG isValidPng fail: IEND length or trailing', length, nextOffset, bytes.length);
          return false;
        }
      }

      const storedCrc = ((bytes[nextOffset - 4] << 24) | (bytes[nextOffset - 3] << 16) | (bytes[nextOffset - 2] << 8) | bytes[nextOffset - 1]) >>> 0;
      const chunkTypeAndData = bytes.subarray(typeOffset, dataOffset + length);
      const computedCrc = crc32(chunkTypeAndData);
      if (computedCrc !== storedCrc) {
        console.log('DEBUG isValidPng fail: CRC mismatch for', type, storedCrc.toString(16), computedCrc.toString(16));
        return false;
      }

      offset = nextOffset;
      if (hasIend) break;
    }

    if (!hasIhdr || !hasIend) console.log('DEBUG isValidPng fail: missing IHDR or IEND', hasIhdr, hasIend);
    return hasIhdr && hasIend;
  }

  async function isValidCachedResponse(res, path = '') {
    if (!res || res.status !== 200) return false;
    const contentType = res.headers?.get?.('content-type') || '';
    if (/text\/html/i.test(contentType)) return false;
    const cl = res.headers?.get?.('content-length');
    if (cl && parseInt(cl, 10) === 0) return false;
    let buf;
    try {
      const clone = res.clone ? res.clone() : res;
      buf = await clone.arrayBuffer();
      if (!buf || buf.byteLength === 0) return false;
    } catch {
      return false;
    }

    const bytes = new Uint8Array(buf);
    const lowerPath = typeof path === 'string' ? path.toLowerCase() : '';
    const lowerType = contentType.toLowerCase();

    // PNG check: magic number 89 50 4E 47 0D 0A 1A 0A, followed by IHDR chunk and chunk CRC verification
    if (lowerPath.endsWith('.png') || lowerType.includes('image/png')) {
      if (!isValidPng(bytes)) return false;
      if (typeof globalThis.createImageBitmap === 'function') {
        try {
          const bmp = await globalThis.createImageBitmap(new Blob([bytes], { type: 'image/png' }));
          bmp?.close?.();
        } catch {
          return false;
        }
      }
    } else if (lowerPath.endsWith('.jpg') || lowerPath.endsWith('.jpeg') || lowerType.includes('image/jpeg')) {
      if (bytes.length < 3) return false;
      if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return false;
    } else if (lowerPath.endsWith('.webp') || lowerType.includes('image/webp')) {
      if (bytes.length < 12) return false;
      const isRiff = bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46;
      const isWebp = bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
      if (!isRiff || !isWebp) return false;
    } else if (lowerPath.endsWith('.ogg') || lowerType.includes('audio/ogg')) {
      if (bytes.length < 4) return false;
      if (bytes[0] !== 0x4f || bytes[1] !== 0x67 || bytes[2] !== 0x67 || bytes[3] !== 0x53) return false;
    } else if (lowerPath.endsWith('.wav') || lowerType.includes('audio/wav') || lowerType.includes('audio/x-wav')) {
      if (bytes.length < 12) return false;
      const isRiff = bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46;
      const isWave = bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45;
      if (!isRiff || !isWave) return false;
    } else if (lowerPath.endsWith('.json') || lowerType.includes('application/json')) {
      try {
        const text = new TextDecoder().decode(bytes);
        JSON.parse(text);
      } catch {
        return false;
      }
    }
    return true;
  }

  async function serverAssetAvailable(path, signal) {
    const probeController = new AbortController();
    const abortProbe = () => probeController.abort();
    signal?.addEventListener('abort', abortProbe, { once: true });
    let timer;
    try {
      const probeRequest = async () => {
        let response = await doFetch(path, { method: 'HEAD', cache: 'no-cache', signal: probeController.signal });
        if (response?.status === 405) {
          response = await doFetch(path, { method: 'GET', cache: 'no-cache', signal: probeController.signal });
        }
        return response;
      };
      const probe = await Promise.race([
        probeRequest(),
        new Promise((resolve) => { timer = setTimeout(() => { probeController.abort(); resolve(null); }, 5000); }),
      ]);
      if (signal?.aborted || paused) throw new DOMException('Paused', 'AbortError');
      const hosted = probe && probe.status === 200 && !/text\/html/i.test(probe.headers?.get('content-type') || '');
      if (probe?.body?.cancel) {
        try { await probe.body.cancel(); } catch { /* ignore */ }
      }
      return !!hosted;
    } catch (err) {
      if (signal?.aborted || paused) throw err;
      return false;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abortProbe);
    }
  }

  async function validRecords(records, parts, signal, { startup = false, serverPathsVerified = false, onProgress } = {}) {
    const cache = await cachesApi.open(IMPORTED_ASSET_CACHE);
    const valid = new Set();
    let importedPaths = null;
    let releaseCache = null;
    const installed = startup && store.getItem(readyKey) === '1';
    const releaseCacheName = releaseAssetCache(version);
    for (const [index, part] of parts.entries()) {
      if (paused || signal?.aborted) throw new DOMException('Paused', 'AbortError');
      onProgress?.(index, parts.length);
      const record = records[part.id];
      if (!record || record.sha256 !== part.sha256 || !Array.isArray(record.paths) || !Array.isArray(record.serverPaths)) continue;
      const releasePaths = Array.isArray(record.releasePaths) ? record.releasePaths : [];
      const serverPaths = record.serverPaths;
      if (!record.paths.length && !releasePaths.length && !serverPaths.length) continue;
      // The release paths are only recorded after a verified ZIP has been imported.
      const quick = startup && (installed || releasePaths.length > 0);
      const probePaths = (paths) => quick && paths.length > 2 ? [paths[0], paths[paths.length - 1]] : paths;
      let present = true;
      if (releasePaths.length) releaseCache ||= await cachesApi.open(releaseCacheName);
      let paths = record.paths;
      if (quick && paths.length > 2) {
        // Pruning updates the index, so a removed path must still trigger verification.
        importedPaths ??= await listImportedPaths(cachesApi);
        if (paths.every((path) => importedPaths.has(path))) paths = probePaths(paths);
      }
      const entries = [
        ...paths.map((path) => ({ cache, path })),
        ...probePaths(releasePaths).map((path) => ({ cache: releaseCache, path })),
      ];
      let nextEntry = 0;
      const checkEntries = async () => {
        while (present && nextEntry < entries.length) {
          if (paused || signal?.aborted) throw new DOMException('Paused', 'AbortError');
          const { cache: entryCache, path } = entries[nextEntry++];
          const res = await entryCache.match(path);
          if (!res || !await isValidCachedResponse(res, path)) { present = false; break; }
        }
      };
      await Promise.all(Array.from({ length: Math.min(16, entries.length) }, checkEntries));
      let nextServerPath = 0;
      const checkServerPaths = async () => {
        while (present && nextServerPath < serverPaths.length) {
          if (paused || signal?.aborted) throw new DOMException('Paused', 'AbortError');
          if (!await serverAssetAvailable(serverPaths[nextServerPath++], signal)) present = false;
        }
      };
      if (present && serverPaths.length && !serverPathsVerified) {
        await Promise.all(Array.from({ length: Math.min(startup ? 8 : 1, serverPaths.length) }, checkServerPaths));
      }
      if (present) valid.add(part.id);
    }
    onProgress?.(parts.length, parts.length);
    return valid;
  }

  const createEmptyPart = (p, idx, isDone = false) => ({
    id: p.id,
    index: idx + 1,
    bytes: p.bytes || 0,
    receivedBytes: isDone ? (p.bytes || 0) : 0,
    percent: isDone ? 100 : 0,
    status: isDone ? 'completed' : 'pending',
    stage: isDone ? 'completed' : 'pending',
    extractDone: 0,
    extractTotal: 0,
    extractBytesDone: 0,
    extractBytesTotal: 0,
    extractPercent: isDone ? 100 : 0,
    manifestDone: 0,
    manifestTotal: 0,
    manifestPercent: isDone ? 100 : 0,
    importPercent: isDone ? 100 : 0,
    error: null,
    timings: { downloadMs: 0, shaMs: 0, extractMs: 0, manifestMs: 0, commitMs: 0 },
  });

  let state = {
    phase: 'checking',
    ready: false,
    totalParts: 0,
    completedParts: 0,
    hasStagedParts: false,
    currentPartIndex: 0,
    currentPartId: '',
    downloadingIndex: 0,
    importingIndex: 0,
    parts: [],
    totalBytes: 0,
    receivedBytes: 0,
    percent: 0,
    speed: 0,
    speedText: '',
    etaSeconds: 0,
    etaText: '',
    extractSpeed: 0,
    extractSpeedText: '',
    statusText: '正在检查本地素材…',
    checkProgress: null,
    checkSlow: false,
    importProgress: null,
    finalizingStage: null,
    error: null,
    errorCode: null,
    errorStage: null,
    credential: null,
  };

  const listeners = new Set();
  let controller = null;
  let verifyController = null;
  let activeImportEngine = null;
  let running = null;
  let paused = false;
  let queuedRestart = null;
  let resolveQueuedRestart = null;
  let reinstallPending = false;
  let queuedBackground = false;
  let notifyImportSlot = () => {};
  let checkPromise = null;
  let checkController = null;
  let checkOpId = 0;
  let bgController = null;
  let sessionVerified = null;
  let cacheInvalidated = false;
  let lastEmitAt = 0;

  const unsubscribeCacheInvalidation = onAssetCacheInvalidated(() => {
    cacheInvalidated = true;
    sessionVerified = null;
    store.removeItem(readyKey);
    store.removeItem(credentialKey);
  });

  const snapshot = (next = state) => ({
    ...next,
    parts: Array.isArray(next.parts) ? next.parts.map((p) => ({ ...p, timings: p.timings ? { ...p.timings } : undefined })) : [],
    checkProgress: next.checkProgress ? { ...next.checkProgress } : null,
    importProgress: next.importProgress ? { ...next.importProgress } : null,
  });

  const emit = () => {
    lastEmitAt = Date.now();
    const snap = snapshot(state);
    state = snap;
    for (const listener of [...listeners]) listener(snap);
  };

  const emitThrottled = (force = false) => {
    if (force || Date.now() - lastEmitAt >= 100) emit();
  };

  const setState = (patch) => {
    state = { ...state, ...patch };
  };

  const trace = (type, detail = {}) => {
    if (typeof onEvent === 'function') {
      try { onEvent({ type, at: nowMs(), ...detail }); } catch { /* ignore */ }
    }
  };

  function getFinishedPartIds() {
    try {
      const raw = store.getItem(partsKey);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  }

  function addFinishedPartId(partId) {
    const current = new Set(getFinishedPartIds());
    current.add(partId);
    store.setItem(partsKey, JSON.stringify([...current]));
  }

  function isValidLightweightResponse(res) {
    if (!res || res.status !== 200) return false;
    const contentType = res.headers?.get?.('content-type') || '';
    if (/text\/html/i.test(contentType)) return false;
    const cl = res.headers?.get?.('content-length');
    if (cl != null && cl !== '' && parseInt(cl, 10) <= 0) return false;
    return true;
  }

  async function verifyLightweightCredential(cred, records, signal, remainingMs) {
    if (!cachesApi?.open) return { ok: false, reason: 'cache_missing' };
    const cacheOpen = await runWithDeadline(
      () => cachesApi.open(IMPORTED_ASSET_CACHE),
      Math.max(1, Math.min(cacheReadTimeoutMs, remainingMs())),
      signal,
    );
    if (!cacheOpen.ok) {
      return { ok: false, reason: cacheOpen.reason === 'aborted' ? 'aborted' : 'cache_read_failed' };
    }
    const cache = cacheOpen.value;
    let releaseCache = null;
    const hasReleasePaths = records.__parts.some((p) => (records[p.id]?.releasePaths?.length || 0) > 0);
    if (hasReleasePaths) {
      const relOpen = await runWithDeadline(
        () => cachesApi.open(releaseAssetCache(version)),
        Math.max(1, Math.min(cacheReadTimeoutMs, remainingMs())),
        signal,
      );
      if (!relOpen.ok) {
        return { ok: false, reason: relOpen.reason === 'aborted' ? 'aborted' : 'cache_read_failed' };
      }
      releaseCache = relOpen.value;
    }

    const needsImportedIndex = records.__parts.some((p) => (records[p.id]?.paths?.length || 0) > 0);
    if (needsImportedIndex) {
      const indexRes = await runWithDeadline(
        () => listImportedPaths(cachesApi),
        Math.max(1, Math.min(cacheReadTimeoutMs, remainingMs())),
        signal,
      );
      if (!indexRes.ok) {
        return { ok: false, reason: indexRes.reason === 'aborted' ? 'aborted' : 'cache_read_failed' };
      }
      const importedPaths = indexRes.value;
      for (const part of records.__parts) {
        const rec = records[part.id];
        if (!rec?.paths?.length) continue;
        if (!rec.paths.every((p) => importedPaths.has(p))) {
          return { ok: false, reason: 'pruned_or_missing' };
        }
      }
    }

    const samples = collectRepresentativeSamples(records);
    for (const sample of samples) {
      const targetCache = sample.kind === 'release' ? releaseCache : cache;
      if (!targetCache) return { ok: false, reason: 'cache_missing' };
      if (signal?.aborted) return { ok: false, reason: 'aborted' };
      const hit = await runWithDeadline(
        () => targetCache.match(sample.path),
        Math.max(1, Math.min(cacheReadTimeoutMs, remainingMs())),
        signal,
      );
      if (!hit.ok) return { ok: false, reason: hit.reason === 'aborted' ? 'aborted' : 'cache_read_failed' };
      if (!isValidLightweightResponse(hit.value)) return { ok: false, reason: 'corrupt_or_missing' };
    }
    return { ok: true, samples };
  }

  function collectRepresentativeSamples(records) {
    if (!Array.isArray(records?.__parts) || !records.__parts.length) return [];
    const raw = [];
    const sampleIndices = records.__parts.length > 1 ? [0, records.__parts.length - 1] : [0];
    for (const idx of sampleIndices) {
      const part = records.__parts[idx];
      const rec = records[part.id];
      if (rec?.paths?.length) {
        raw.push({ kind: 'imported', path: rec.paths[0] });
        if (rec.paths.length > 1) raw.push({ kind: 'imported', path: rec.paths[rec.paths.length - 1] });
      }
      if (rec?.releasePaths?.length) {
        raw.push({ kind: 'release', path: rec.releasePaths[0] });
        if (rec.releasePaths.length > 1) raw.push({ kind: 'release', path: rec.releasePaths[rec.releasePaths.length - 1] });
      }
    }
    const dedup = [];
    const seen = new Set();
    for (const item of raw) {
      const k = `${item.kind}:${item.path}`;
      if (!seen.has(k)) { seen.add(k); dedup.push(item); }
    }
    return dedup;
  }

  async function buildCredential({ parts, records, manifestsIdentity = null, previousCred = null }) {
    const partsIdentity = await computePartsIdentity(parts);
    const hasServerDependencies = parts.some((p) => (records[p.id]?.serverPaths?.length || 0) > 0);
    const prevGen = Number.isInteger(previousCred?.generation) ? previousCred.generation : 0;
    return {
      schemaVersion: INSTALL_CREDENTIAL_SCHEMA,
      appVersion: version,
      assetVersion: version,
      partsIdentity,
      manifestsIdentity: manifestsIdentity || previousCred?.manifestsIdentity || { assets: null, localAssets: null, localFx: null },
      parts: parts.map(({ id, sha256 }) => ({ id, sha256 })),
      caches: {
        imported: IMPORTED_ASSET_CACHE,
        release: releaseAssetCache(version),
      },
      hasServerDependencies,
      generation: prevGen + 1,
      committedAt: Date.now(),
    };
  }

  async function inspectManifestHead(url, signal, timeoutMs) {
    const step = await fetchWithTransientRetry(
      doFetch,
      url,
      { method: 'HEAD', cache: 'no-cache' },
      timeoutMs,
      signal,
      { retries: 1 },
    );
    if (!step.ok || !step.value) return { ok: false, reason: step.reason };
    const resp = step.value;
    if (!resp.ok || /text\/html/i.test(resp.headers?.get?.('content-type') || '')) return { ok: false, status: resp.status };
    return { ok: true, etag: resp.headers?.get?.('etag') || null };
  }

  async function verifyManifestsInBackground(opId, cred) {
    if (!cred || typeof doFetch !== 'function') return;
    bgController?.abort();
    const bg = new AbortController();
    bgController = bg;
    const signal = bg.signal;
    const isCurrent = () => opId === checkOpId && !signal.aborted && !running;
    try {
      const candidates = ['/api/asset-part/manifest', '/data/asset-manifest.json', manifestUrl || defaultManifestUrl(version)];
      for (const url of candidates) {
        if (!isCurrent()) return;
        const step = await runWithDeadline(async (reqSignal) => {
          const resp = await doFetch(url, { cache: 'no-store', signal: reqSignal });
          if (!resp?.ok || /text\/html/i.test(resp.headers?.get?.('content-type') || '')) return null;
          return resp.json().catch(() => null);
        }, 4000, signal);
        if (!isCurrent()) return;
        if (step.ok && isValidReleaseManifest(step.value)) {
          // A fallback manifest may predate this browser's intact installation.
          if (step.value.stale === true) return;
          const latestIdentity = await computePartsIdentity(step.value.parts);
          if (!isCurrent()) return;
          if (cred.partsIdentity && latestIdentity !== cred.partsIdentity) {
            trace('background_update_detected', { previousIdentity: cred.partsIdentity, latestIdentity });
            if (autoUpdate) {
              if (bgController === bg) bgController = null;
              void start(false, { background: true });
              return;
            }
            await clearCredential();
            store.removeItem(readyKey);
            sessionVerified = null;
            cacheInvalidated = true;
            setState({
              phase: 'idle',
              ready: false,
              credential: null,
              statusText: '检测到同版本素材更新，请重新下载或修复素材',
            });
            emit();
            return;
          }
          break;
        }
      }

      if (cred.manifestsIdentity?.assets) {
        if (!isCurrent()) return;
        const head = await inspectManifestHead('/data/assets.json', signal, 3000);
        if (!isCurrent()) return;
        if (head.ok && head.etag && head.etag !== cred.manifestsIdentity.assets) {
          // Verify actual manifest JSON before invalidating so non-JSON fallbacks don't trip it.
          const step = await runWithDeadline(async (reqSignal) => {
            const resp = await doFetch('/data/assets.json', { cache: 'no-cache', signal: reqSignal });
            if (!resp?.ok || /text\/html/i.test(resp.headers?.get?.('content-type') || '')) return null;
            return resp.json().catch(() => null);
          }, 3000, signal);
          if (!isCurrent()) return;
          if (step.ok && isValidAssetsManifestDoc(step.value)) {
            await clearCredential();
            store.removeItem(readyKey);
            sessionVerified = null;
            cacheInvalidated = true;
            setState({
              phase: 'idle',
              ready: false,
              credential: null,
              statusText: '检测到素材清单变更，请检查并修复素材',
            });
            emit();
          }
        }
      }
    } catch { /* Background network errors never invalidate a complete local install. */ }
    finally {
      if (bgController === bg) bgController = null;
    }
  }

  async function inspectStartup(signal, reportProgress, { retry = false, deadlineAt } = {}) {
    const remainingMs = () => Math.max(1, deadlineAt - Date.now());
    const savedHosted = readSavedHostedRevision();
    if (savedHosted) {
      reportProgress('manifest');
      if (savedHosted.manifests && (savedHosted.manifests.localAssets || savedHosted.manifests.localFx)) {
        const hostedStep = await runWithDeadline(async (reqSignal) => {
          const resp = await doFetch('/api/asset-part/hosted', { cache: 'no-store', signal: reqSignal });
          return resp?.ok ? resp.json().catch(() => null) : null;
        }, Math.min(3000, remainingMs()), signal);
        const h = hostedStep.ok ? hostedStep.value : null;
        if (h?.complete === true && h.manifests &&
          h.manifests.assets === savedHosted.manifests.assets &&
          h.manifests.localAssets === savedHosted.manifests.localAssets &&
          h.manifests.localFx === savedHosted.manifests.localFx) {
          return { ready: true, reason: 'self_hosted' };
        }
      } else if (savedHosted.revision) {
        const rev = await manifestRevision(doFetch, signal, Math.min(1500, remainingMs()));
        if (rev && rev === savedHosted.revision) {
          return { ready: true, reason: 'self_hosted' };
        }
      }
      reportProgress('local');
    }

    const inspectHosted = () => checkAssetReadiness({
      version,
      fetch: doFetch,
      caches: null,
      storage: { getItem: () => null, setItem: () => {} },
      onProgress: (done, total) => reportProgress('server', done, total),
      onStage: reportProgress,
      signal,
      onHostedVerified: saveHostedRevision,
      hostedTimeoutMs: retry ? Math.min(60000, remainingMs()) : Math.min(5000, remainingMs()),
      deadlineAt,
      pollIntervalMs: hostedPollMs,
    });

    let result = { ready: false };
    let completedParts = 0;
    let hasStagedParts = false;
    let serverPathsRevision = null;
    let cacheReadFailure = null;
    let existingCredential = null;

    if (cachesApi?.open) {
      const metaRead = await runWithDeadline(async () => {
        const records = await readRecords();
        const credential = await readCredential();
        return { records, credential };
      }, Math.min(cacheReadTimeoutMs, remainingMs()), signal);

      if (!metaRead.ok) {
        if (metaRead.reason === 'aborted' || signal.aborted) return null;
        cacheReadFailure = metaRead.reason === 'timeout' ? 'cache_read_failed' : 'cache_read_failed';
      } else {
        const { records, credential } = metaRead.value;
        existingCredential = credential;
        if (!records?.__parts?.length && existingCredential) {
          await clearCredential();
        }
        if (records?.__parts?.length) {
          const hasServerDeps = records.__parts.some((part) => records[part.id]?.serverPaths?.length > 0);
          const credValid = !cacheInvalidated && isValidCredential(credential, records);
          if (existingCredential && !isValidCredential(existingCredential, records)) {
            await clearCredential();
          }

          if (credValid && !hasServerDeps) {
            reportProgress('local', 0, records.__parts.length);
            const lw = await verifyLightweightCredential(credential, records, signal, remainingMs);
            if (lw.reason === 'aborted' || signal.aborted) return null;
            if (lw.ok) {
              reportProgress('local', records.__parts.length, records.__parts.length);
              if (globalThis.navigator?.serviceWorker) {
                reportProgress('worker');
                const swRes = await ensureImportedAssetWorker(globalThis.navigator, globalThis.isSecureContext, { timeoutMs: Math.min(3000, remainingMs()) });
                if (!swRes.ok) {
                  const hosted = await inspectHosted();
                  if (hosted.ready) return { ...hosted, completedParts: records.__parts.length, hasStagedParts };
                  return {
                    ready: false,
                    errorCode: 'worker_uncontrolled',
                    errorStage: 'worker',
                    error: `Service Worker 注册失败 (${swRes.reason})，无法启用本地缓存`,
                  };
                }
              }
              return { ready: true, reason: 'local', lightweight: true, credential, samples: lw.samples, hasServerDeps: false };
            }
            if (lw.reason === 'cache_read_failed') {
              cacheReadFailure = 'cache_read_failed';
            } else {
              await clearCredential();
            }
          }

          if (!cacheReadFailure) {
            try {
              if (hasServerDeps) {
                reportProgress('manifest');
                serverPathsRevision = await manifestRevision(doFetch, signal, Math.min(2000, remainingMs()));
              }
              const serverPathsVerified = !!serverPathsRevision && serverPathsRevision === store.getItem(serverPathsKey);
              const valid = await validRecords(records, records.__parts, signal, {
                startup: true,
                serverPathsVerified,
                onProgress: (done, total) => reportProgress('local', done, total),
              });
              completedParts = valid.size;
              result = { ready: valid.size === records.__parts.length };
              if (result.ready) {
                if (globalThis.navigator?.serviceWorker) {
                  reportProgress('worker');
                  const swRes = await ensureImportedAssetWorker(globalThis.navigator, globalThis.isSecureContext, { timeoutMs: Math.min(3000, remainingMs()) });
                  if (!swRes.ok) {
                    const hosted = await inspectHosted();
                    if (hosted.ready) return { ...hosted, completedParts, hasStagedParts };
                    return {
                      ready: false,
                      errorCode: 'worker_uncontrolled',
                      errorStage: 'worker',
                      error: `Service Worker 注册失败 (${swRes.reason})，无法启用本地缓存`,
                    };
                  }
                }
                const migratedCred = await buildCredential({
                  parts: records.__parts,
                  records,
                  manifestsIdentity: serverPathsRevision ? { assets: serverPathsRevision, localAssets: null, localFx: null } : null,
                  previousCred: existingCredential,
                });
                await writeCredential(migratedCred);
                return {
                  ready: true,
                  reason: 'local',
                  migrated: true,
                  credential: migratedCred,
                  samples: collectRepresentativeSamples(records),
                  serverPathsRevision,
                  hasServerDeps,
                };
              }
              if (!completedParts && cachesApi?.open) {
                try {
                  reportProgress('local');
                  const staged = await cachesApi.open(`sp-asset-parts-download-${version}`);
                  for (const part of records.__parts) {
                    if (signal.aborted) return null;
                    if (typeof part?.id !== 'string' || !/^[a-f0-9]{64}$/i.test(part.sha256 || '')) continue;
                    if (await staged.match(stagingUrl(part))) {
                      hasStagedParts = true;
                      break;
                    }
                  }
                } catch { /* Staging is optional and will be rechecked when downloading. */ }
              }
            } catch (err) {
              if (signal.aborted) return null;
              if (err?.name !== 'AbortError') cacheReadFailure = null;
            }
          }
        }
      }
    }

    if (signal.aborted) return null;
    const hosted = await inspectHosted();
    if (hosted.ready) return { ...hosted, completedParts, hasStagedParts };
    if (cacheReadFailure && hosted.reason !== 'missing') {
      return { ready: false, reason: 'unavailable', errorCode: cacheReadFailure, errorStage: 'local', completedParts, hasStagedParts };
    }
    return { ...hosted, completedParts, hasStagedParts };
  }

  const checkTimeoutMessage = (errorCode) => {
    if (errorCode === 'server_index_building') return '服务器仍在构建素材索引，等待超时，请重试';
    if (errorCode === 'cache_read_failed') return '读取本地素材缓存超时或失败，请重试';
    if (errorCode === 'network_unavailable') return '网络连接暂不可用，无法完成素材检查，请重试';
    return '请求超时，请重试';
  };

  async function sessionReuseValid() {
    if (!sessionVerified || !state.ready || state.phase !== 'complete' || cacheInvalidated) return false;
    if (sessionVerified.reason !== 'local') return true;
    if (store.getItem(readyKey) !== '1') return false;
    if (globalThis.navigator?.serviceWorker && !globalThis.navigator.serviceWorker.controller) return false;
    if (sessionVerified.samples?.length && cachesApi?.open) {
      try {
        const imp = await cachesApi.open(IMPORTED_ASSET_CACHE);
        let rel = null;
        for (const s of sessionVerified.samples) {
          const c = s.kind === 'release' ? (rel ||= await cachesApi.open(releaseAssetCache(version))) : imp;
          const hit = await c.match(s.path);
          if (!isValidLightweightResponse(hit)) return false;
        }
      } catch {
        return false;
      }
    }
    return true;
  }

  function check({ retry = false, force = false } = {}) {
    if (running) return Promise.resolve(state);
    if (!retry && !force && checkPromise) return checkPromise;

    if (retry || force) {
      bgController?.abort();
      checkController?.abort();
      checkPromise = null;
    }

    const opId = ++checkOpId;
    const localController = new AbortController();
    checkController = localController;
    const deadlineAt = Date.now() + checkBudgetMs;

    let slowTimer = null;
    let budgetTimer = null;
    let budgetExceeded = false;

    const runCheck = async () => {
      if (!retry && !force && await sessionReuseValid()) {
        if (checkController === localController) checkController = null;
        return state;
      }
      if (!retry && !force && sessionVerified) {
        sessionVerified = null;
        await clearCredential();
      }
      if (opId !== checkOpId || running || localController.signal.aborted) {
        if (checkController === localController) checkController = null;
        return state;
      }

      cacheInvalidated = false;
      setState({
        phase: 'checking',
        statusText: '正在检查本地素材…',
        checkProgress: null,
        checkSlow: false,
        error: null,
        errorCode: null,
        errorStage: null,
      });
      emit();

      slowTimer = setTimeout(() => {
        if (opId !== checkOpId || localController.signal.aborted || running) return;
        setState({
          checkSlow: true,
          statusText: '检查耗时较长，正在自动继续…',
        });
        emit();
      }, checkSlowMs);

      budgetTimer = setTimeout(() => {
        budgetExceeded = true;
        localController.abort();
      }, checkBudgetMs);

      let result = null;
      try {
        result = await inspectStartup(localController.signal, (stage, done = 0, total = 0) => {
          if (opId !== checkOpId || running || localController.signal.aborted) return;
          setState({ checkProgress: { stage, done, total } });
          emitThrottled(done === 0 || done === total);
        }, { retry, deadlineAt });
      } catch {
        result = null;
      } finally {
        clearTimeout(slowTimer);
        clearTimeout(budgetTimer);
        if (checkController === localController) checkController = null;
      }

      if (opId !== checkOpId || running) return state;
      if (localController.signal.aborted && !budgetExceeded) return state;

      if (!result || result.reason === 'unavailable' || budgetExceeded) {
        const errorCode = result?.errorCode || (budgetExceeded ? 'timeout' : 'network_unavailable');
        const errorStage = result?.errorStage || state.checkProgress?.stage || 'local';
        sessionVerified = null;
        setState({
          phase: 'check_timeout',
          ready: false,
          checkSlow: false,
          errorCode,
          errorStage,
          statusText: checkTimeoutMessage(errorCode),
        });
      } else if (result.ready) {
        if (result.reason === 'local') {
          store.setItem(readyKey, '1');
          if (result.serverPathsRevision) store.setItem(serverPathsKey, result.serverPathsRevision);
          else store.removeItem(serverPathsKey);
        } else {
          store.removeItem(readyKey);
          store.removeItem(serverPathsKey);
        }
        sessionVerified = {
          reason: result.reason,
          at: Date.now(),
          credential: result.credential || null,
          samples: result.samples || [],
        };
        setState({
          phase: 'complete',
          ready: true,
          percent: 100,
          checkSlow: false,
          errorCode: null,
          errorStage: null,
          credential: result.credential || null,
          statusText: '素材已就绪，可直接进入游戏',
        });
        if (result.reason === 'local' && !result.hasServerDeps && backgroundVerify && result.credential) {
          void verifyManifestsInBackground(opId, result.credential);
        }
      } else if (result.error) {
        store.removeItem(readyKey);
        sessionVerified = null;
        setState({
          phase: 'error',
          ready: false,
          checkSlow: false,
          error: result.error,
          errorCode: result.errorCode || 'worker_uncontrolled',
          errorStage: result.errorStage || 'worker',
          statusText: result.error,
        });
      } else {
        store.removeItem(readyKey);
        store.removeItem(serverPathsKey);
        saveHostedRevision(null);
        sessionVerified = null;
        setState({
          phase: 'idle',
          ready: false,
          checkSlow: false,
          completedParts: result.completedParts || 0,
          hasStagedParts: !!result.hasStagedParts,
          errorCode: result.errorCode || 'cache_missing',
          errorStage: result.errorStage || 'local',
          statusText: '需要下载完整素材以进入游戏',
        });
      }
      emit();
      return state;
    };

    const p = runCheck().finally(() => {
      if (checkPromise === p) checkPromise = null;
    });
    checkPromise = p;
    return p;
  }

  async function downloadStream(url, expectedBytes, onProgress, expectedSha256 = null) {
    const effectiveUrl = withPartSha256Url(url, expectedSha256);
    const cacheMode = hasContentHashUrl(effectiveUrl) ? 'default' : 'no-store';
    const isGitee = typeof effectiveUrl === 'string' && (effectiveUrl.includes('gitee.com') || effectiveUrl.includes('foruda.gitee.com'));
    const targetUrl = isGitee ? `/api/asset-part/stream?url=${encodeURIComponent(effectiveUrl)}` : effectiveUrl;
    let response;
    if (isGitee) {
      let triedDirect = false;
      try {
        response = await doFetch(targetUrl, { signal: controller?.signal, cache: cacheMode });
        if (!response.ok || /text\/html/i.test(response.headers?.get('content-type') || '')) {
          triedDirect = true;
          response = await doFetch(effectiveUrl, { signal: controller?.signal, cache: cacheMode });
        }
      } catch (err) {
        if (!triedDirect) {
          response = await doFetch(effectiveUrl, { signal: controller?.signal, cache: cacheMode });
        } else {
          throw err;
        }
      }
    } else {
      response = await doFetch(effectiveUrl, { signal: controller?.signal, cache: cacheMode });
    }
    if (!response.ok) {
      throw Object.assign(new Error(`下载失败 HTTP ${response.status}`), { status: response.status });
    }
    if (/text\/html/i.test(response.headers?.get('content-type') || '')) {
      throw Object.assign(new Error('未找到资源分包 (返回HTML)'), { status: 'html' });
    }

    const reader = response.body?.getReader ? response.body.getReader() : null;
    if (!reader) {
      const buf = new Uint8Array(await response.arrayBuffer());
      onProgress(buf.byteLength);
      return buf;
    }

    const clHeader = parseInt(response.headers?.get?.('content-length') || '', 10);
    const allocHint = Number.isFinite(clHeader) && clHeader > 0
      ? clHeader
      : (Number.isFinite(expectedBytes) && expectedBytes > 0 && expectedBytes <= 512 * 1024 * 1024 ? expectedBytes : 0);

    let prealloc = allocHint > 0 ? new Uint8Array(allocHint) : null;
    let chunks = prealloc ? null : [];
    let received = 0;
    for (;;) {
      if (paused) throw new DOMException('Paused', 'AbortError');
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        if (prealloc) {
          if (received + value.byteLength <= prealloc.byteLength) {
            prealloc.set(value, received);
          } else {
            chunks = [prealloc.subarray(0, received), value];
            prealloc = null;
          }
        } else {
          chunks.push(value);
        }
        received += value.byteLength;
        onProgress(value.byteLength);
      }
    }
    if (prealloc) {
      return received === prealloc.byteLength ? prealloc : prealloc.slice(0, received);
    }
    if (chunks.length === 1) return chunks[0];
    const full = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      full.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return full;
  }

  async function run(reinstall = false, { background = false } = {}) {
    if (typeof globalThis.isSecureContext === 'boolean' && !globalThis.isSecureContext) {
      setState({
        phase: 'error',
        error: '请使用 HTTPS 或 localhost 下载素材',
        errorCode: 'insecure',
        statusText: '请使用 HTTPS 或 localhost 下载素材',
      });
      emit();
      return;
    }
    bgController?.abort();
    checkController?.abort();
    checkOpId++;
    const previousSessionVerified = sessionVerified;
    sessionVerified = null;
    paused = false;
    controller = new AbortController();
    setState({
      phase: 'downloading',
      error: null,
      errorCode: null,
      errorStage: null,
      checkSlow: false,
      finalizingStage: null,
      extractSpeed: 0,
      extractSpeedText: '',
      statusText: '正在获取下载清单…',
    });
    emit();

    let previousCredential = null;
    let hasPreviousInstall = false;
    try {
      const candidates = [
        '/api/asset-part/manifest',
        '/data/asset-manifest.json',
        manifestUrl || defaultManifestUrl(version),
      ];
      let manifest = null;
      for (const url of candidates) {
        try {
          const resp = await doFetch(url, { cache: 'no-store', signal: controller.signal });
          if (resp && resp.ok && !/text\/html/i.test(resp.headers?.get('content-type') || '')) {
            const data = await resp.json();
            if (isValidReleaseManifest(data)) {
              manifest = data;
              break;
            }
          }
        } catch { /* fallback to next candidate */ }
      }

      if (!manifest || !Array.isArray(manifest.parts) || !manifest.parts.length) {
        throw new Error('无法读取素材发布清单，请检查网络连接');
      }

      const allParts = manifest.parts;
      const storedRecords = await readRecords();
      previousCredential = await readCredential();
      const previousParts = Array.isArray(storedRecords?.__parts) ? storedRecords.__parts : null;
      const hasValidPrevCred = isValidCredential(previousCredential, storedRecords);
      if (!reinstall && previousParts?.length && (store.getItem(readyKey) === '1' || hasValidPrevCred)) {
        if (hasValidPrevCred) {
          hasPreviousInstall = true;
        } else {
          try {
            const verifiedPrev = await validRecords(storedRecords, previousParts, controller.signal, { startup: true });
            hasPreviousInstall = verifiedPrev.size === previousParts.length;
          } catch {
            hasPreviousInstall = false;
          }
        }
      }

      let records = null;
      let finishedIds = new Set();

      if (reinstall) {
        const reinstallRecords = await readReinstallRecords();
        if (reinstallRecords && reinstallRecords.__parts) {
          finishedIds = await validRecords(reinstallRecords, allParts, controller.signal);
        }
        records = reinstallRecords || {};
        records.__parts = allParts.map(({ id, sha256 }) => ({ id, sha256 }));
        await writeReinstallRecords(records);
      } else if (hasPreviousInstall) {
        // Use an independent pending ledger so an interrupted update never overwrites the intact install.
        finishedIds = await validRecords(storedRecords, allParts, controller.signal);
        const pendingRecords = await readReinstallRecords();
        const pendingParts = pendingRecords
          ? allParts.filter((part) => !finishedIds.has(part.id) && pendingRecords[part.id]?.sha256 === part.sha256)
          : [];
        const pendingValidIds = pendingParts.length
          ? await validRecords(pendingRecords, pendingParts, controller.signal)
          : new Set();
        records = {
          __parts: allParts.map(({ id, sha256 }) => ({ id, sha256 })),
        };
        for (const part of allParts) {
          if (finishedIds.has(part.id) && storedRecords?.[part.id]) {
            records[part.id] = storedRecords[part.id];
          } else if (pendingValidIds.has(part.id) && pendingRecords?.[part.id]) {
            records[part.id] = pendingRecords[part.id];
            finishedIds.add(part.id);
          }
        }
        await writeReinstallRecords(records);
      } else {
        store.removeItem(serverPathsKey);
        records = storedRecords;
        if (records) {
          records.__parts = allParts.map(({ id, sha256 }) => ({ id, sha256 }));
          finishedIds = await validRecords(records, allParts, controller.signal);
          await writeRecords(records);
        } else {
          finishedIds = new Set(getFinishedPartIds());
        }
      }
      const totalBytes = allParts.reduce((sum, p) => sum + (p.bytes || 0), 0);
      let receivedBytes = allParts
        .filter((p) => finishedIds.has(p.id))
        .reduce((sum, p) => sum + (p.bytes || 0), 0);

      const remainingParts = allParts.filter((p) => !finishedIds.has(p.id));
      const initialParts = allParts.map((p, idx) => createEmptyPart(p, idx, finishedIds.has(p.id)));

      setState({
        totalParts: allParts.length,
        completedParts: finishedIds.size,
        totalBytes,
        receivedBytes,
        percent: totalBytes > 0 ? Math.floor((receivedBytes / totalBytes) * 100) : 0,
        parts: initialParts,
      });

      const manifestIdentities = { assets: null, localAssets: null, localFx: null };

      if (!remainingParts.length) {
        if (globalThis.navigator?.serviceWorker) {
          const swRes = await ensureImportedAssetWorker();
          if (!swRes.ok) {
            throw Object.assign(new Error(`Service Worker 注册失败 (${swRes.reason})，无法启用本地缓存`), { errorCode: 'worker_uncontrolled' });
          }
        }
        store.removeItem(serverPathsKey);
        if (reinstall || hasPreviousInstall) {
          const reinstallRec = await readReinstallRecords();
          const recordsToCommit = (reinstallRec && Object.keys(reinstallRec).length > 0) ? reinstallRec : records;
          if (recordsToCommit) {
            await writeRecords(recordsToCommit);
            await clearReinstallRecords();
          }
        } else if (records) {
          await writeRecords(records);
          await clearReinstallRecords();
        }
        const cred = await buildCredential({
          parts: allParts,
          records: records || {},
          manifestsIdentity: manifestIdentities,
          previousCred: previousCredential,
        });
        await writeCredential(cred);
        store.setItem(partsKey, JSON.stringify(allParts.map((part) => part.id)));
        store.setItem(readyKey, '1');
        cacheInvalidated = false;
        sessionVerified = {
          reason: 'local',
          at: Date.now(),
          credential: cred,
          samples: collectRepresentativeSamples(records || {}),
        };
        setState({
          phase: 'complete',
          ready: true,
          percent: 100,
          downloadingIndex: 0,
          importingIndex: 0,
          speed: 0,
          speedText: '',
          etaSeconds: 0,
          etaText: '',
          extractSpeed: 0,
          extractSpeedText: '',
          importProgress: null,
          credential: cred,
          statusText: '素材已就绪！',
        });
        emit();
        return;
      }

      const updatePart = (partIdx, patch) => {
        const nextParts = state.parts.map((p) => (p.index === partIdx ? { ...p, ...patch } : p));
        setState({ parts: nextParts });
      };

      const refreshStatusText = () => {
        if (state.phase === 'complete') {
          setState({ statusText: '素材下载与导入完成！' });
        } else if (state.importProgress) {
          const ip = state.importProgress;
          const stageLabel = ip.stage === 'reading_zip' ? '正在读取压缩目录…'
            : ip.stage === 'manifest_prepare' ? '正在准备清单校验…'
            : ip.stage === 'manifest' ? (ip.total > 0 ? `正在校验清单与写入缓存（${ip.done} / ${ip.total} 个文件）` : '正在校验清单与写入缓存…')
            : ip.stage === 'saving_cache' ? '正在保存缓存索引…'
            : ip.stage === 'committing' ? '正在保存安装记录…'
            : ip.total > 0 ? `正在解压写入 ${ip.percent ?? 0}%（${ip.done} / ${ip.total} 个文件）` : '正在解压写入…';
          setState({ statusText: `分包 #${ip.partIndex}：${stageLabel}` });
        } else if (state.finalizingStage === 'worker') {
          setState({ statusText: '正在启用本地素材服务…' });
        } else if (state.finalizingStage === 'credential') {
          setState({ statusText: '正在提交安装凭据…' });
        } else if (state.completedParts === state.totalParts) {
          setState({ statusText: '正在完成素材导入…' });
        } else {
          setState({ statusText: `正在下载素材 (${state.completedParts}/${state.totalParts})…` });
        }
      };

      let speedSamples = [];
      const updateThroughput = (bytesDelta) => {
        const now = Date.now();
        speedSamples.push({ at: now, bytes: bytesDelta });
        const windowThreshold = now - 2000;
        speedSamples = speedSamples.filter((s) => s.at >= windowThreshold);
        const windowBytes = speedSamples.reduce((acc, s) => acc + s.bytes, 0);
        const windowDuration = Math.max(0.2, (now - (speedSamples[0]?.at || now)) / 1000);
        const speed = windowBytes / windowDuration;
        const remaining = Math.max(0, totalBytes - receivedBytes);
        const eta = speed > 1024 ? remaining / speed : 0;
        setState({
          speed,
          speedText: speed > 0 ? `${formatBytes(speed)}/s` : '',
          etaSeconds: eta,
          etaText: eta > 0 ? formatDuration(eta) : '计算中…',
          percent: totalBytes > 0 ? Math.min(100, Math.floor((receivedBytes / totalBytes) * 100)) : 0,
        });
        emitThrottled(false);
      };

      let extractSamples = [];
      let lastExtractBytes = 0;
      const updateExtractThroughput = (bytesDone) => {
        const delta = Math.max(0, bytesDone - lastExtractBytes);
        lastExtractBytes = bytesDone;
        if (!delta) return state.extractSpeed;
        const now = Date.now();
        extractSamples.push({ at: now, bytes: delta });
        const windowThreshold = now - 2000;
        extractSamples = extractSamples.filter((s) => s.at >= windowThreshold);
        const windowBytes = extractSamples.reduce((acc, s) => acc + s.bytes, 0);
        const windowDuration = Math.max(0.2, (now - (extractSamples[0]?.at || now)) / 1000);
        const speed = windowBytes / windowDuration;
        setState({
          extractSpeed: speed,
          extractSpeedText: speed > 0 ? `${formatBytes(speed)}/s` : '',
        });
        return speed;
      };

      const importManifests = new Map();
      const fetchImportManifest = async (url, options) => {
        if (!importManifests.has(url)) {
          const requestController = new AbortController();
          const abortRequest = () => requestController.abort();
          controller.signal.addEventListener('abort', abortRequest, { once: true });
          let timer;
          const request = Promise.race([
            doFetch(url, { ...options, signal: requestController.signal }).then(async (response) => {
              const body = await response.arrayBuffer();
              const headers = [...response.headers.entries()];
              const etag = response.headers?.get?.('etag') || null;
              let bodyHash = null;
              if (response.ok && body.byteLength > 0 && globalThis.crypto?.subtle?.digest) {
                try { bodyHash = await computeSha256(new Uint8Array(body)); } catch { /* ignore */ }
              }
              const identity = etag || bodyHash;
              if (url === '/data/assets.json') manifestIdentities.assets = identity;
              else if (url === '/data/local-assets.json') manifestIdentities.localAssets = identity;
              else if (url === '/data/local-fx.json') manifestIdentities.localFx = identity;
              return { body, status: response.status, statusText: response.statusText, headers };
            }),
            new Promise((resolve, reject) => {
              timer = setTimeout(() => {
                requestController.abort();
                reject(new Error('素材清单请求超时，请重试'));
              }, 15000);
            }),
          ]).finally(() => {
            clearTimeout(timer);
            controller?.signal.removeEventListener('abort', abortRequest);
          });
          importManifests.set(url, request);
        }
        const response = await importManifests.get(url);
        return new Response(response.body.byteLength ? response.body : null, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      };
      const importEngine = importer || createAssetImport({ fetch: fetchImportManifest, caches: cachesApi });
      activeImportEngine = importEngine;

      const deviceMem = Number(globalThis.navigator?.deviceMemory);
      const detectedLowMemory = lowMemory || (Number.isFinite(deviceMem) && deviceMem > 0 && deviceMem <= 2);
      const maxPartBytes = Math.max(...allParts.map((p) => p.bytes || 0), 0);
      const hasExplicitMemoryBudget = Number.isFinite(maxStagedBytes);
      // maxStagedBytes bounds in-memory ZIP buffers (active downloads + unstaged queue + active import).
      const memoryByteBudget = hasExplicitMemoryBudget
        ? Math.max(1, maxStagedBytes)
        : Math.max(1024, 2 * maxPartBytes);
      let maxConcurrency = detectedLowMemory ? 1 : 2;
      const MAX_UNSTAGED_IN_MEMORY_PARTS = detectedLowMemory ? 1 : 2;

      const downloadQueue = [...remainingParts];
      const readyToImportQueue = [];
      const activeTasks = new Set();
      const openedStagingCache = cachesApi?.open ? await cachesApi.open(`sp-asset-parts-download-${version}`).catch(() => null) : null;
      const stagingCache = openedStagingCache?.put && openedStagingCache?.match && openedStagingCache?.delete
        ? openedStagingCache
        : null;
      let stagingAvailable = !!stagingCache;
      let isImporting = false;
      let importTask = Promise.resolve();
      let importError = null;
      let inMemoryBytes = 0;
      let inMemoryCount = 0;
      let importHoldsMemory = false;
      let importWaitingForMemory = false;
      const slotResolvers = [];

      notifyImportSlot = () => {
        while (slotResolvers.length > 0) {
          const r = slotResolvers.shift();
          if (r) r();
        }
      };
      const waitForImportSlot = () => {
        let resolver;
        const p = new Promise((resolve) => {
          resolver = resolve;
          slotResolvers.push(resolve);
        });
        p.cancel = () => {
          const idx = slotResolvers.indexOf(resolver);
          if (idx >= 0) slotResolvers.splice(idx, 1);
        };
        return p;
      };

      const clearDownloadRateIfNetworkDone = () => {
        if (downloadQueue.length === 0 && activeTasks.size === 0) {
          setState({ speed: 0, speedText: '', etaSeconds: 0, etaText: '' });
        }
      };

      const effectiveByteBudget = () => (
        !stagingAvailable && detectedLowMemory && !hasExplicitMemoryBudget
          ? Math.max(1024, maxPartBytes)
          : memoryByteBudget
      );
      const maxInMemoryPartsCap = () => (
        stagingAvailable ? (maxConcurrency + 1) : MAX_UNSTAGED_IN_MEMORY_PARTS
      );

      const canReserveDownload = (part) => {
        if (activeTasks.size >= maxConcurrency) return false;
        if (importWaitingForMemory) return false;
        if (inMemoryCount === 0 && activeTasks.size === 0 && readyToImportQueue.length === 0 && !isImporting) return true;
        if (inMemoryCount >= maxInMemoryPartsCap()) return false;
        if (inMemoryBytes + (part.bytes || 0) > effectiveByteBudget()) return false;
        return true;
      };

      const canReserveImport = (part) => {
        if (activeTasks.size === 0 && !importHoldsMemory) return true;
        if (inMemoryCount >= maxInMemoryPartsCap()) return false;
        if (inMemoryBytes + (part.bytes || 0) > effectiveByteBudget()) return false;
        return true;
      };

      const triggerImport = async () => {
        if (isImporting) return;
        isImporting = true;
        try {
          while (readyToImportQueue.length > 0 && !paused && !importError) {
            const item = readyToImportQueue.shift();
            const { part, partIndex } = item;
            let zipData = item.zipData;
            let holdsMemory = !!zipData;
            let importReservedBytes = holdsMemory ? (item.reservedBytes || 0) : 0;
            if (holdsMemory) importHoldsMemory = true;
            notifyImportSlot();
            try {
              const alreadyVerified = !!zipData && item.verifiedInRun === true &&
                zipData === item.verifiedRef && zipData.byteLength === item.verifiedSize;

              if (!zipData) {
                while (!canReserveImport(part) && !paused && !importError && !controller?.signal?.aborted) {
                  importWaitingForMemory = true;
                  const slotWait = waitForImportSlot();
                  const racers = [slotWait, ...activeTasks];
                  try {
                    await Promise.race(racers);
                  } finally {
                    slotWait.cancel();
                    importWaitingForMemory = false;
                  }
                }
                if (paused || importError || controller?.signal?.aborted) {
                  throw new DOMException('Paused', 'AbortError');
                }
                importReservedBytes = part.bytes || 0;
                inMemoryBytes += importReservedBytes;
                inMemoryCount++;
                holdsMemory = true;
                importHoldsMemory = true;
                const saved = await stagingCache.match(stagingUrl(part, reinstall));
                if (!saved) throw new Error(`分包 ${part.id} 暂存已丢失，请重试`);
                zipData = new Uint8Array(await saved.arrayBuffer());
              }

              if (!alreadyVerified) {
                if (Number.isFinite(part.bytes) && part.bytes > 0 && zipData.byteLength !== part.bytes) {
                  if (stagingCache?.delete) await stagingCache.delete(stagingUrl(part, reinstall)).catch(() => {});
                  updatePart(partIndex, { status: 'error', stage: 'error', error: '文件大小校验失败' });
                  throw Object.assign(new Error(`分包 ${part.id} 校验失败，文件可能已损坏，请重试`), { errorCode: 'corrupt' });
                }
                if (part.sha256) {
                  const tSha0 = nowMs();
                  const actualSha = await computeSha256(zipData);
                  const shaMs = nowMs() - tSha0;
                  if (actualSha.toLowerCase() !== part.sha256.toLowerCase()) {
                    if (stagingCache?.delete) await stagingCache.delete(stagingUrl(part, reinstall)).catch(() => {});
                    updatePart(partIndex, { status: 'error', stage: 'error', error: 'SHA-256 校验失败' });
                    throw Object.assign(new Error(`分包 ${part.id} 校验失败，文件可能已损坏，请重试`), { errorCode: 'corrupt' });
                  }
                  const curPart = state.parts.find((p) => p.index === partIndex);
                  if (curPart) {
                    updatePart(partIndex, { timings: { ...curPart.timings, shaMs: (curPart.timings?.shaMs || 0) + shaMs } });
                  }
                }
              }

              if (paused || controller?.signal?.aborted) throw new DOMException('Paused', 'AbortError');

              const tExtract0 = nowMs();
              lastExtractBytes = 0;
              extractSamples = [];
              trace('import_start', { partId: part.id, partIndex });
              updatePart(partIndex, {
                status: 'importing',
                stage: 'reading_zip',
                extractDone: 0,
                extractTotal: 0,
                extractBytesDone: 0,
                extractBytesTotal: 0,
                extractPercent: null,
                importPercent: 0,
              });
              setState({
                phase: 'importing',
                currentPartId: part.id,
                currentPartIndex: partIndex,
                importingIndex: partIndex,
                finalizingStage: null,
                importProgress: {
                  partId: part.id,
                  partIndex,
                  stage: 'reading_zip',
                  done: 0,
                  total: 0,
                  bytesDone: 0,
                  bytesTotal: 0,
                  percent: null,
                  importPercent: 0,
                  speed: 0,
                  speedText: '',
                },
              });
              clearDownloadRateIfNetworkDone();
              refreshStatusText();
              emit();

              let openedZip = null;
              const releasePaths = importer ? [] : await importReleaseAssetPart(zipData, cachesApi, version, {
                signal: controller.signal,
                onZip: (z) => { openedZip = z; },
                onProgress: (p) => {
                  if (paused || controller?.signal?.aborted) return;
                  const extractPercent = p.bytesTotal > 0
                    ? Math.min(100, Math.floor((p.bytesDone / p.bytesTotal) * 100))
                    : (p.total > 0 ? Math.min(100, Math.floor((p.done / p.total) * 100)) : null);
                  const importPercent = p.stage === 'reading_zip'
                    ? 0
                    : (extractPercent == null ? 0 : Math.min(45, Math.floor(extractPercent * 0.45)));
                  const spd = p.bytesDone > 0 ? updateExtractThroughput(p.bytesDone) : state.extractSpeed;
                  updatePart(partIndex, {
                    status: 'importing',
                    stage: p.stage,
                    extractDone: p.done,
                    extractTotal: p.total,
                    extractBytesDone: p.bytesDone,
                    extractBytesTotal: p.bytesTotal,
                    extractPercent,
                    importPercent,
                  });
                  setState({
                    importProgress: {
                      partId: part.id,
                      partIndex,
                      stage: p.stage,
                      done: p.done,
                      total: p.total,
                      bytesDone: p.bytesDone,
                      bytesTotal: p.bytesTotal,
                      percent: extractPercent,
                      importPercent,
                      speed: spd,
                      speedText: spd > 0 ? `${formatBytes(spd)}/s` : '',
                    },
                  });
                  refreshStatusText();
                  const isEdge = p.stage === 'reading_zip' || p.done === 0 || p.done === 1 || (p.total > 0 && p.done === p.total);
                  emitThrottled(isEdge);
                },
              });
              const extractMs = nowMs() - tExtract0;
              if (paused || controller?.signal?.aborted) throw new DOMException('Paused', 'AbortError');

              const tManifest0 = nowMs();
              const hasRelease = releasePaths.length > 0;
              const baseImportPct = hasRelease ? 45 : 0;
              updatePart(partIndex, {
                stage: 'manifest_prepare',
                importPercent: baseImportPct,
              });
              setState({
                importProgress: {
                  partId: part.id,
                  partIndex,
                  stage: 'manifest_prepare',
                  done: 0,
                  total: 0,
                  bytesDone: 0,
                  bytesTotal: 0,
                  percent: null,
                  importPercent: baseImportPct,
                  speed: state.extractSpeed,
                  speedText: state.extractSpeedText,
                },
              });
              refreshStatusText();
              emit();

              let lastSubstage = null;
              const unsubscribeImport = importEngine.subscribe?.((progress) => {
                if (paused || controller?.signal?.aborted) return;
                if (['complete', 'empty', 'partial', 'error', 'cancelled'].includes(progress.phase)) return;
                if (progress.phase === 'reading') {
                  if (progress.substage && progress.substage !== lastSubstage) {
                    lastSubstage = progress.substage;
                    updatePart(partIndex, {
                      stage: 'manifest_prepare',
                      importPercent: baseImportPct,
                    });
                    setState({
                      importProgress: {
                        partId: part.id,
                        partIndex,
                        stage: 'manifest_prepare',
                        done: 0,
                        total: 0,
                        bytesDone: 0,
                        bytesTotal: 0,
                        percent: null,
                        importPercent: baseImportPct,
                        speed: state.extractSpeed,
                        speedText: state.extractSpeedText,
                      },
                    });
                    refreshStatusText();
                    emitThrottled(true);
                  }
                  return;
                }
                if (progress.phase === 'importing' && progress.substage === 'writing_index') {
                  lastSubstage = 'writing_index';
                  updatePart(partIndex, {
                    stage: 'saving_cache',
                    manifestDone: progress.done,
                    manifestTotal: progress.total,
                    manifestPercent: progress.total > 0 ? 100 : 0,
                    importPercent: 93,
                  });
                  setState({
                    importProgress: {
                      partId: part.id,
                      partIndex,
                      stage: 'saving_cache',
                      done: progress.done,
                      total: progress.total,
                      bytesDone: 0,
                      bytesTotal: 0,
                      percent: 100,
                      importPercent: 93,
                      speed: state.extractSpeed,
                      speedText: state.extractSpeedText,
                    },
                  });
                  refreshStatusText();
                  emitThrottled(true);
                  return;
                }
                if ((progress.phase === undefined || progress.phase === 'importing') && progress.total > 0) {
                  if (lastSubstage === 'writing_index') return;
                  const mPct = Math.min(100, Math.floor((progress.done / progress.total) * 100));
                  const iPct = hasRelease ? Math.min(90, 45 + Math.floor(mPct * 0.45)) : Math.min(90, Math.floor(mPct * 0.9));
                  updatePart(partIndex, {
                    stage: 'manifest',
                    manifestDone: progress.done,
                    manifestTotal: progress.total,
                    manifestPercent: mPct,
                    importPercent: iPct,
                  });
                  setState({
                    importProgress: {
                      partId: part.id,
                      partIndex,
                      stage: 'manifest',
                      done: progress.done,
                      total: progress.total,
                      bytesDone: 0,
                      bytesTotal: 0,
                      percent: mPct,
                      importPercent: iPct,
                      speed: state.extractSpeed,
                      speedText: state.extractSpeedText,
                    },
                  });
                  refreshStatusText();
                  emitThrottled(progress.done === 0 || progress.done === progress.total);
                }
              });
              try {
                await importEngine.start({
                  type: 'zip',
                  data: zipData,
                  ...(openedZip ? { openedZip } : {}),
                  ...(!importer ? { releaseVersion: version } : {}),
                  signal: controller.signal,
                });
              } finally {
                openedZip = null;
                unsubscribeImport?.();
              }
              if (paused || controller?.signal?.aborted) throw new DOMException('Paused', 'AbortError');
              const manifestMs = nowMs() - tManifest0;

              const importState = importEngine.get?.();
              let isComplete = false;
              let serverPaths = [];
              if (importState) {
                if (importState.phase === 'cancelled') {
                  throw new DOMException('Paused', 'AbortError');
                }
                if (importState.phase === 'complete') {
                  isComplete = true;
                } else if (releasePaths.length && importState.phase === 'empty') {
                  isComplete = true;
                } else if (importState.failed === 0 && !importState.error) {
                  const rejected = (typeof importEngine.getRejected === 'function' ? importEngine.getRejected() : null) ||
                    importState.rejectedEntries || [];
                  if (rejected.length > 0 && (importState.accepted > 0 || releasePaths.length > 0)) {
                    updatePart(partIndex, { stage: 'saving_cache', importPercent: 93 });
                    setState({
                      importProgress: {
                        partId: part.id,
                        partIndex,
                        stage: 'saving_cache',
                        done: 0,
                        total: rejected.length,
                        bytesDone: 0,
                        bytesTotal: 0,
                        percent: null,
                        importPercent: 93,
                        speed: state.extractSpeed,
                        speedText: state.extractSpeedText,
                      },
                    });
                    refreshStatusText();
                    emit();
                    let allServerHosted = true;
                    const verifiedServerPaths = [];
                    for (const entry of rejected) {
                      if (paused || controller?.signal?.aborted) {
                        throw new DOMException('Paused', 'AbortError');
                      }
                      const hosted = await serverAssetAvailable(entry.url, controller?.signal);
                      if (!hosted) {
                        allServerHosted = false;
                        break;
                      }
                      verifiedServerPaths.push(entry.url);
                    }
                    if (allServerHosted) {
                      isComplete = true;
                      serverPaths = verifiedServerPaths;
                    }
                  }
                }
              } else {
                isComplete = true;
              }

              if (!isComplete) {
                throw new Error(`分包 ${part.id} 导入未完成，请重试`);
              }

              const tCommit0 = nowMs();
              updatePart(partIndex, { stage: 'committing', importPercent: 96 });
              setState({
                importProgress: {
                  partId: part.id,
                  partIndex,
                  stage: 'committing',
                  done: 0,
                  total: 1,
                  bytesDone: 0,
                  bytesTotal: 0,
                  percent: null,
                  importPercent: 96,
                  speed: state.extractSpeed,
                  speedText: state.extractSpeedText,
                },
              });
              refreshStatusText();
              emit();

              if (records) {
                records[part.id] = {
                  sha256: part.sha256,
                  paths: importEngine.getStoredPaths(),
                  releasePaths,
                  serverPaths: serverPaths || [],
                };
                if (reinstall || hasPreviousInstall) {
                  await writeReinstallRecords(records);
                } else {
                  await writeRecords(records);
                }
              }
              if (stagingCache?.delete) await stagingCache.delete(stagingUrl(part, reinstall));
              if (!reinstall && !hasPreviousInstall) addFinishedPartId(part.id);
              const commitMs = nowMs() - tCommit0;
              const curPart = state.parts.find((p) => p.index === partIndex);
              updatePart(partIndex, {
                status: 'completed',
                stage: 'completed',
                percent: 100,
                extractPercent: 100,
                manifestPercent: 100,
                importPercent: 100,
                timings: {
                  ...(curPart?.timings || {}),
                  extractMs,
                  manifestMs,
                  commitMs,
                },
              });
              setState({
                completedParts: state.completedParts + 1,
                importProgress: null,
              });
              clearDownloadRateIfNetworkDone();
              refreshStatusText();
              trace('import_complete', { partId: part.id, partIndex, extractMs, manifestMs, commitMs });
              emit();
            } finally {
              if (holdsMemory) {
                holdsMemory = false;
                importHoldsMemory = false;
                inMemoryBytes = Math.max(0, inMemoryBytes - importReservedBytes);
                inMemoryCount = Math.max(0, inMemoryCount - 1);
                importReservedBytes = 0;
              }
              item.zipData = null;
              item.reservedBytes = 0;
              item.verifiedRef = null;
              zipData = null;
              notifyImportSlot();
            }
          }
        } catch (err) {
          importError ||= err;
          controller?.abort();
          setState({ importProgress: null });
        } finally {
          isImporting = false;
          importWaitingForMemory = false;
          notifyImportSlot();
        }
      };

      const runDownloader = async (part, reserved) => {
        let holdsDownloadMem = true;
        let downloadReserved = reserved;
        const partIndex = allParts.findIndex((p) => p.id === part.id) + 1;
        const releaseDownloadMem = () => {
          if (!holdsDownloadMem) return;
          holdsDownloadMem = false;
          inMemoryBytes = Math.max(0, inMemoryBytes - downloadReserved);
          inMemoryCount = Math.max(0, inMemoryCount - 1);
          downloadReserved = 0;
          notifyImportSlot();
        };
        let handedToQueue = false;
        try {
          if (paused || importError) return;
          const tDown0 = nowMs();
          trace('download_start', { partId: part.id, partIndex });
          updatePart(partIndex, { status: 'downloading', stage: 'downloading', receivedBytes: 0, percent: 0 });
          setState({ downloadingIndex: partIndex });
          refreshStatusText();
          emit();

          let partReceived = 0;
          let zipData = null;
          let staged = false;
          let shaMs = 0;
          if (stagingAvailable && stagingCache) {
            try {
              const saved = await stagingCache.match(stagingUrl(part, reinstall));
              if (saved) {
                const bytes = new Uint8Array(await saved.arrayBuffer());
                const tSha0 = nowMs();
                const shaOk = bytes.byteLength === part.bytes &&
                  (!part.sha256 || (await computeSha256(bytes)).toLowerCase() === part.sha256.toLowerCase());
                shaMs += nowMs() - tSha0;
                if (shaOk) {
                  staged = true;
                  receivedBytes += bytes.byteLength;
                  setState({
                    receivedBytes,
                    percent: totalBytes > 0 ? Math.min(100, Math.floor((receivedBytes / totalBytes) * 100)) : 0,
                  });
                  updatePart(partIndex, { receivedBytes: bytes.byteLength, percent: 100 });
                } else if (stagingCache.delete) {
                  await stagingCache.delete(stagingUrl(part, reinstall));
                }
              }
            } catch { /* A missing or unreadable staging cache requires a download. */ }
          }
          if (!staged) {
            let idleTimer;
            const resetIdleTimer = () => {
              clearTimeout(idleTimer);
              idleTimer = setTimeout(() => {
                importError ||= new Error(`分包 ${part.id} 下载超时，请重试`);
                controller?.abort();
                notifyImportSlot();
              }, 30000);
            };
            resetIdleTimer();
            try {
              zipData = await downloadStream(part.url, part.bytes, (chunkBytes) => {
                resetIdleTimer();
                receivedBytes += chunkBytes;
                partReceived += chunkBytes;
                const pPct = part.bytes > 0 ? Math.min(100, Math.floor((partReceived / part.bytes) * 100)) : 0;
                updatePart(partIndex, { receivedBytes: partReceived, percent: pPct });
                setState({ receivedBytes });
                updateThroughput(chunkBytes);
              }, part.sha256);
            } finally {
              clearTimeout(idleTimer);
            }
          }
          const downloadMs = nowMs() - tDown0;
          if (paused || importError) return;

          updatePart(partIndex, { status: 'verifying', stage: 'verifying', percent: 100 });
          emit();

          let verifiedInRun = staged;
          if (!staged && zipData) {
            if (Number.isFinite(part.bytes) && part.bytes > 0 && zipData.byteLength !== part.bytes) {
              updatePart(partIndex, { status: 'error', stage: 'error', error: '文件大小校验失败' });
              emit();
              throw Object.assign(new Error(`分包 ${part.id} 校验失败，文件可能已损坏，请重试`), { errorCode: 'corrupt' });
            }
            if (part.sha256) {
              const tSha0 = nowMs();
              const actualSha = await computeSha256(zipData);
              shaMs += nowMs() - tSha0;
              if (actualSha.toLowerCase() !== part.sha256.toLowerCase()) {
                updatePart(partIndex, { status: 'error', stage: 'error', error: 'SHA-256 校验失败' });
                emit();
                throw Object.assign(new Error(`分包 ${part.id} 校验失败，文件可能已损坏，请重试`), { errorCode: 'corrupt' });
              }
              verifiedInRun = true;
            }
          }

          if (stagingAvailable && stagingCache && !staged && zipData) {
            try {
              await stagingCache.put(stagingUrl(part, reinstall), new Response(zipData));
              staged = true;
            } catch {
              // Disk/quota pressure: degrade staging & concurrency to bounded in-memory mode.
              stagingAvailable = false;
              maxConcurrency = 1;
            }
          }
          if (paused || importError) return;

          // Release JS heap buffer and memory budget immediately once persisted in stagingCache.
          let queuedZipData = null;
          let carriedReserved = 0;
          let queuedVerifiedRef = null;
          const verifiedSize = zipData ? zipData.byteLength : (part.bytes || 0);
          if (staged) {
            zipData = null;
            releaseDownloadMem();
          } else {
            queuedZipData = zipData;
            queuedVerifiedRef = zipData;
            carriedReserved = downloadReserved;
            holdsDownloadMem = false;
            downloadReserved = 0;
            zipData = null;
          }

          const curPart = state.parts.find((p) => p.index === partIndex);
          updatePart(partIndex, {
            status: 'waiting_import',
            stage: 'waiting_import',
            percent: 100,
            importPercent: 0,
            timings: { ...(curPart?.timings || {}), downloadMs, shaMs },
          });
          trace('download_complete', { partId: part.id, partIndex, downloadMs, shaMs, staged });

          handedToQueue = true;
          readyToImportQueue.push({
            part,
            partIndex,
            staged,
            reservedBytes: carriedReserved,
            zipData: queuedZipData,
            verifiedInRun: !staged && verifiedInRun,
            verifiedRef: queuedVerifiedRef,
            verifiedSize,
          });
          emit();
          if (!isImporting) importTask = triggerImport();
        } finally {
          if (!handedToQueue) {
            releaseDownloadMem();
          }
        }
      };

      try {
        while (downloadQueue.length > 0 && !paused && !importError) {
          while (downloadQueue.length > 0 && !canReserveDownload(downloadQueue[0]) && !paused && !importError) {
            const slotWait = waitForImportSlot();
            const racers = [slotWait, ...activeTasks];
            if (isImporting) racers.push(importTask);
            try {
              await Promise.race(racers);
            } finally {
              slotWait.cancel();
            }
          }
          if (paused || importError || downloadQueue.length === 0) break;

          if (canReserveDownload(downloadQueue[0])) {
            const nextPart = downloadQueue.shift();
            const reserved = nextPart.bytes || 0;
            inMemoryBytes += reserved;
            inMemoryCount++;
            const task = runDownloader(nextPart, reserved)
              .catch((err) => {
                if (!paused) importError ||= err;
                controller?.abort();
                notifyImportSlot();
              })
              .finally(() => {
                activeTasks.delete(task);
                clearDownloadRateIfNetworkDone();
                notifyImportSlot();
              });
            activeTasks.add(task);
          }
        }

        await Promise.allSettled(activeTasks);
        clearDownloadRateIfNetworkDone();
        while (readyToImportQueue.length > 0 || isImporting) {
          if (!isImporting && readyToImportQueue.length > 0 && !paused && !importError) {
            importTask = triggerImport();
          }
          await importTask;
          if (paused || importError) break;
        }
        if (importError) throw importError;
      } finally {
        while (readyToImportQueue.length > 0) {
          const leftover = readyToImportQueue.shift();
          if (leftover?.reservedBytes) {
            inMemoryBytes = Math.max(0, inMemoryBytes - leftover.reservedBytes);
            inMemoryCount = Math.max(0, inMemoryCount - 1);
            leftover.reservedBytes = 0;
          }
          if (leftover) {
            leftover.zipData = null;
            leftover.verifiedRef = null;
          }
        }
      }

      if (paused) {
        setState({
          phase: 'paused',
          speed: 0,
          speedText: '',
          etaSeconds: 0,
          etaText: '',
          extractSpeed: 0,
          extractSpeedText: '',
          importProgress: null,
          finalizingStage: null,
          statusText: '下载已暂停',
        });
        emit();
      } else {
        if (globalThis.navigator?.serviceWorker) {
          setState({ finalizingStage: 'worker', importProgress: null });
          refreshStatusText();
          emit();
          const swRes = await ensureImportedAssetWorker();
          if (!swRes.ok) {
            throw Object.assign(new Error(`Service Worker 注册失败 (${swRes.reason})，无法启用本地缓存`), { errorCode: 'worker_uncontrolled' });
          }
        }
        setState({ finalizingStage: 'credential', importProgress: null });
        refreshStatusText();
        emit();
        store.removeItem(serverPathsKey);
        if ((reinstall || hasPreviousInstall) && records) {
          await writeRecords(records);
          await clearReinstallRecords();
        }
        const cred = await buildCredential({
          parts: allParts,
          records: records || {},
          manifestsIdentity: manifestIdentities,
          previousCred: previousCredential,
        });
        await writeCredential(cred);
        store.setItem(partsKey, JSON.stringify(allParts.map((part) => part.id)));
        store.setItem(readyKey, '1');
        cacheInvalidated = false;
        sessionVerified = {
          reason: 'local',
          at: Date.now(),
          credential: cred,
          samples: collectRepresentativeSamples(records || {}),
        };
        setState({
          phase: 'complete',
          ready: true,
          percent: 100,
          downloadingIndex: 0,
          importingIndex: 0,
          speed: 0,
          speedText: '',
          etaSeconds: 0,
          etaText: '',
          extractSpeed: 0,
          extractSpeedText: '',
          importProgress: null,
          finalizingStage: null,
          credential: cred,
          statusText: '素材下载与导入完成！',
        });
        emit();
      }
    } catch (err) {
      if (paused || err?.name === 'AbortError') {
        setState({
          phase: 'paused',
          speed: 0,
          speedText: '',
          etaSeconds: 0,
          etaText: '',
          extractSpeed: 0,
          extractSpeedText: '',
          importProgress: null,
          finalizingStage: null,
          statusText: '下载已暂停',
        });
      } else {
        let liveValid = false;
        let stored = null;
        if (!err?.message?.includes('Service Worker') && !paused) {
          verifyController = new AbortController();
          try {
            stored = await readRecords();
            if (stored?.__parts?.length && !paused) {
              const v = await validRecords(stored, stored.__parts, verifyController.signal);
              if (v.size === stored.__parts.length) {
                liveValid = true;
              }
            }
          } catch { /* ignore */ }
          finally {
            verifyController = null;
          }
        }

        if (paused) {
          setState({
            phase: 'paused',
            speed: 0,
            speedText: '',
            etaSeconds: 0,
            etaText: '',
            extractSpeed: 0,
            extractSpeedText: '',
            importProgress: null,
            finalizingStage: null,
            statusText: '下载已暂停',
          });
          emit();
          return;
        }

        const restoredCred = liveValid ? (previousCredential || await readCredential()) : null;
        if (!liveValid) {
          store.removeItem(readyKey);
          sessionVerified = null;
        } else {
          store.setItem(readyKey, '1');
        }

        if (liveValid && background) {
          trace('background_update_failed', { error: err?.message || String(err) });
          sessionVerified = previousSessionVerified || (restoredCred ? {
            reason: 'local',
            at: Date.now(),
            credential: restoredCred,
            samples: collectRepresentativeSamples(stored || {}),
          } : null);
          setState({
            phase: 'complete',
            ready: true,
            percent: 100,
            totalParts: 0,
            completedParts: 0,
            parts: [],
            totalBytes: 0,
            receivedBytes: 0,
            downloadingIndex: 0,
            importingIndex: 0,
            speed: 0,
            speedText: '',
            etaSeconds: 0,
            etaText: '',
            extractSpeed: 0,
            extractSpeedText: '',
            importProgress: null,
            finalizingStage: null,
            error: null,
            errorCode: null,
            errorStage: null,
            credential: restoredCred || state.credential,
            statusText: '素材已就绪，可直接进入游戏',
          });
        } else {
          setState({
            phase: 'error',
            ready: liveValid,
            speed: 0,
            speedText: '',
            etaSeconds: 0,
            etaText: '',
            extractSpeed: 0,
            extractSpeedText: '',
            importProgress: null,
            finalizingStage: null,
            credential: liveValid ? (restoredCred || state.credential) : state.credential,
            error: err.message || '下载出错，请重试',
            errorCode: err.errorCode || null,
            statusText: `下载未完成：${err.message || '未知错误'}`,
          });
        }
      }
      emit();
    } finally {
      controller = null;
      verifyController = null;
      activeImportEngine = null;
    }
  }

  function start(reinstall = false, { background = false } = {}) {
    if (running) {
      if (paused) {
        reinstallPending = reinstall;
        queuedBackground = background && !reinstall;
        queuedRestart ||= new Promise((resolve) => { resolveQueuedRestart = resolve; });
        return queuedRestart;
      }
      return running;
    }
    reinstallPending = reinstall;
    const isBackground = background && !reinstall;
    const locks = globalThis.navigator?.locks;
    const execute = () => run(reinstallPending, { background: isBackground });
    const task = (locks?.request ? locks.request('sp-asset-part-install', execute) : execute()).finally(() => {
      if (state.phase === 'complete') reinstallPending = false;
      running = null;
      if (queuedRestart) {
        const done = resolveQueuedRestart;
        const nextReinstall = reinstallPending;
        const nextBg = queuedBackground;
        queuedRestart = null;
        resolveQueuedRestart = null;
        queuedBackground = false;
        paused = false;
        done?.(start(nextReinstall, { background: nextBg }));
      }
    });
    running = task;
    return task;
  }

  return {
    get: () => state,
    emit,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    invalidate(reason = 'manual') {
      cacheInvalidated = true;
      sessionVerified = null;
      store.removeItem(readyKey);
      notifyAssetCacheInvalidated(reason);
      void clearCredential();
    },
    destroy() {
      bgController?.abort();
      checkController?.abort();
      controller?.abort();
      verifyController?.abort();
      activeImportEngine?.cancel?.();
      unsubscribeCacheInvalidation?.();
    },
    check,
    reinstall() {
      return start(true);
    },
    start,
    pause() {
      paused = true;
      if (queuedRestart) {
        const done = resolveQueuedRestart;
        queuedRestart = null;
        resolveQueuedRestart = null;
        done?.(state);
      }
      controller?.abort();
      verifyController?.abort();
      activeImportEngine?.cancel?.();
      notifyImportSlot?.();
      setState({
        phase: 'paused',
        speed: 0,
        speedText: '',
        etaSeconds: 0,
        etaText: '',
        extractSpeed: 0,
        extractSpeedText: '',
        importProgress: null,
        finalizingStage: null,
        statusText: '下载已暂停',
      });
      emit();
    },
    resume() {
      return start(reinstallPending);
    },
  };
}

export const assetPartDownloader = createAssetPartDownloader();
