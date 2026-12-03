// Server-side asset distribution helper: provides same-origin proxying for Gitee Release parts
// to bypass browser CORS / CSP limitations while keeping verified SHA-256 integrity on the client.

import fsPromises from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { APP_VERSION } from '../../shared/constants.js';
import { sendError, sendJson } from './common.js';
import { ROOT } from './config.js';

const GITEE_BASE = 'https://gitee.com/CrimsonAishia/stronghold-protocol/releases/download';
const ALLOWED_HOSTS = new Set(['gitee.com', 'foruda.gitee.com']);
const ALLOWED_METADATA_NAMES = new Set(['assets.json', 'local-assets.json', 'local-fx.json']);
const MANIFEST_CACHE_FILE = path.join(ROOT, 'data', 'asset-manifest.json');
const DEFAULT_MANIFEST_TTL_MS = 30_000;
const DEFAULT_FETCH_TIMEOUT_MS = 3_000;
const DEFAULT_STREAM_TIMEOUT_MS = 30_000;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const HASH_SEGMENT_RE = /\/~[0-9a-f]{16}(?:\/|$)/i;

export function isAllowedDownloadUrl(rawUrl, allowedHosts = ALLOWED_HOSTS) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return allowedHosts.has(host) || host.endsWith('.gitee.com');
  } catch {
    return false;
  }
}

export function hasContentHashUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const sha = parsed.searchParams.get('sha256');
    if (sha && SHA256_RE.test(sha)) return true;
    return HASH_SEGMENT_RE.test(parsed.pathname);
  } catch {
    return false;
  }
}

export function isValidAssetManifest(data, expectedVersion = APP_VERSION, allowedHosts = ALLOWED_HOSTS) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (data.schemaVersion !== 1) return false;
  if (typeof data.version !== 'string' || data.version !== expectedVersion) return false;
  if (!Array.isArray(data.parts) || data.parts.length === 0) return false;

  const partIds = new Set();
  for (const part of data.parts) {
    if (!part || typeof part !== 'object' || Array.isArray(part)) return false;
    if (typeof part.id !== 'string' || !part.id || partIds.has(part.id)) return false;
    partIds.add(part.id);
    if (typeof part.url !== 'string' || !isAllowedDownloadUrl(part.url, allowedHosts)) return false;
    if (!Number.isSafeInteger(part.bytes) || part.bytes <= 0) return false;
    if (typeof part.sha256 !== 'string' || !SHA256_RE.test(part.sha256)) return false;
  }

  if (data.metadata !== undefined) {
    if (!Array.isArray(data.metadata)) return false;
    const metaNames = new Set();
    for (const item of data.metadata) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
      if (typeof item.name !== 'string' || !ALLOWED_METADATA_NAMES.has(item.name) || metaNames.has(item.name)) return false;
      metaNames.add(item.name);
      if (typeof item.url !== 'string' || !isAllowedDownloadUrl(item.url, allowedHosts)) return false;
      if (!Number.isSafeInteger(item.bytes) || item.bytes <= 0) return false;
      if (typeof item.sha256 !== 'string' || !SHA256_RE.test(item.sha256)) return false;
    }
  }

  return true;
}

function stripTransientFields(manifest) {
  const { stale: _stale, ...clean } = manifest;
  return clean;
}

function normalizeFs(fsImpl) {
  if (fsImpl?.promises) return fsImpl.promises;
  return fsImpl || fsPromises;
}

export function createAssetDistribution({
  version = APP_VERSION,
  cacheFile = MANIFEST_CACHE_FILE,
  fetch: doFetch = (...args) => globalThis.fetch(...args),
  fs: fsImpl = fsPromises,
  now = () => Date.now(),
  ttlMs = DEFAULT_MANIFEST_TTL_MS,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  streamTimeoutMs = DEFAULT_STREAM_TIMEOUT_MS,
  giteeBase = GITEE_BASE,
  allowedHosts = ALLOWED_HOSTS,
} = {}) {
  const fsApi = normalizeFs(fsImpl);
  let memEntry = null;
  let lastValidData = null;
  let diskBootstrapped = false;
  let inFlight = null;
  let tmpSeq = 0;
  const metadataCache = new Map();
  const metadataPending = new Map();

  async function readDiskFallback() {
    if (diskBootstrapped) return;
    diskBootstrapped = true;
    try {
      const content = await fsApi.readFile(cacheFile, 'utf8');
      const parsed = JSON.parse(content);
      if (isValidAssetManifest(parsed, version, allowedHosts)) {
        lastValidData ||= stripTransientFields(parsed);
      }
    } catch { /* ignore absent or invalid disk cache */ }
  }

  async function writeCacheAtomically(data) {
    const dir = path.dirname(cacheFile);
    const tmpFile = path.join(dir, `${path.basename(cacheFile)}.${process.pid}.${++tmpSeq}.tmp`);
    try {
      await fsApi.mkdir(dir, { recursive: true });
      await fsApi.writeFile(tmpFile, JSON.stringify(data, null, 2) + '\n', 'utf8');
      await fsApi.rename(tmpFile, cacheFile);
    } catch {
      try { await fsApi.unlink?.(tmpFile); } catch { /* ignore cleanup error */ }
    }
  }

  async function fetchUpstreamManifest() {
    const remoteUrl = `${giteeBase}/assets-v${encodeURIComponent(version)}/manifest.json`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
    try {
      const upstream = await doFetch(remoteUrl, {
        redirect: 'follow',
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!upstream?.ok) {
        return {
          ok: false,
          title: '获取素材发布清单失败',
          detail: `上游返回 HTTP ${upstream?.status ?? 'unknown'}`,
        };
      }
      const data = await upstream.json();
      if (!isValidAssetManifest(data, version, allowedHosts)) {
        return {
          ok: false,
          title: '获取素材发布清单失败',
          detail: '远端清单结构或版本校验失败',
        };
      }
      const clean = stripTransientFields(data);
      memEntry = { data: clean, fetchedAt: now() };
      lastValidData = clean;
      await writeCacheAtomically(clean);
      return { ok: true, data: clean, stale: false };
    } catch (err) {
      return {
        ok: false,
        title: '连接素材发布源失败',
        detail: err?.name === 'AbortError' ? '请求上游清单超时' : (err?.message || String(err)),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function resolveManifest() {
    if (memEntry && ttlMs > 0 && (now() - memEntry.fetchedAt) < ttlMs) {
      return { ok: true, data: memEntry.data, stale: false };
    }
    if (inFlight) return inFlight;

    inFlight = (async () => {
      await readDiskFallback();
      const fetched = await fetchUpstreamManifest();
      if (fetched.ok) return fetched;
      if (lastValidData) {
        return { ok: true, data: { ...lastValidData, stale: true }, stale: true };
      }
      return fetched;
    })().finally(() => {
      inFlight = null;
    });

    return inFlight;
  }

  // Release ZIPs install art in the browser, not on the host. A CDN host with no local extraction still needs
  // the release's optional-art lists so the UI can discover those already downloaded files.
  async function resolveMetadata(name) {
    if (name !== 'local-assets.json' && name !== 'local-fx.json') return null;
    const resolved = await resolveManifest();
    const previous = metadataCache.get(name);
    if (!resolved.ok) return previous?.data || null;
    const item = resolved.data.metadata?.find(entry => entry.name === name);
    if (!item) return null;
    if (previous?.sha256 === item.sha256) return previous.data;
    if (metadataPending.has(name)) return metadataPending.get(name);
    const request = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
      try {
        const response = await doFetch(item.url, { cache: 'no-store', redirect: 'follow', signal: controller.signal });
        if (!response?.ok) return previous?.data || null;
        const body = Buffer.from(await response.arrayBuffer());
        if (body.length !== item.bytes || createHash('sha256').update(body).digest('hex') !== item.sha256.toLowerCase()) {
          return previous?.data || null;
        }
        const data = JSON.parse(body.toString('utf8'));
        if (!data || typeof data !== 'object' || !data.groups || typeof data.groups !== 'object' || Array.isArray(data.groups)) {
          return previous?.data || null;
        }
        metadataCache.set(name, { sha256: item.sha256, data });
        return data;
      } catch {
        return previous?.data || null;
      } finally {
        clearTimeout(timer);
      }
    })().finally(() => metadataPending.delete(name));
    metadataPending.set(name, request);
    return request;
  }

  async function handleAssetManifest(req, res) {
    const result = await resolveManifest();
    if (result.ok) {
      if (result.stale) res.setHeader?.('X-Asset-Manifest-Stale', '1');
      sendJson(req, res, 200, result.data);
      return;
    }
    sendError(req, res, 502, result.title, result.detail);
  }

  async function handleAssetStream(req, res, query) {
    const params = new URLSearchParams(query || '');
    const targetUrl = params.get('url');
    if (!targetUrl || !isAllowedDownloadUrl(targetUrl, allowedHosts)) {
      sendError(req, res, 400, '请求的资源地址无效或未经授权');
      return;
    }

    const immutable = hasContentHashUrl(targetUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, streamTimeoutMs));
    const onClose = () => {
      if (!res?.writableEnded) controller.abort();
    };
    res?.on?.('close', onClose);

    try {
      const upstream = await doFetch(targetUrl, {
        redirect: 'follow',
        cache: immutable ? 'default' : 'no-store',
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!upstream?.ok) {
        const status = upstream?.status ?? 502;
        sendError(req, res, status >= 500 ? 502 : status, '获取分包数据失败', `HTTP ${status}`);
        return;
      }

      const headers = {
        'Content-Type': upstream.headers?.get?.('content-type') || 'application/zip',
        'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-store',
        'Access-Control-Allow-Origin': '*',
      };
      const len = upstream.headers?.get?.('content-length');
      if (len) headers['Content-Length'] = len;

      res.writeHead(200, headers);
      if (req.method === 'HEAD') {
        if (typeof upstream.body?.cancel === 'function') await upstream.body.cancel();
        else upstream.body?.destroy?.();
        res.end();
        return;
      }

      if (upstream.body) {
        const source = typeof upstream.body.pipe === 'function' ? upstream.body : Readable.fromWeb(upstream.body);
        await pipeline(source, res);
      } else {
        res.end();
      }
    } catch (err) {
      if (!res.headersSent) {
        sendError(req, res, 502, '下载分包中断', err?.message || String(err));
      } else {
        res.destroy(err);
      }
    } finally {
      clearTimeout(timer);
      res?.off?.('close', onClose);
      res?.removeListener?.('close', onClose);
    }
  }

  return {
    handleAssetManifest,
    handleAssetStream,
    resolveManifest,
    resolveMetadata,
  };
}

const defaultDistribution = createAssetDistribution();

export const handleAssetManifest = defaultDistribution.handleAssetManifest;
export const handleAssetStream = defaultDistribution.handleAssetStream;
export const resolveAssetMetadata = defaultDistribution.resolveMetadata;
