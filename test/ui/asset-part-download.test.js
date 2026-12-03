import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { hash16 } from '../../server/http/assetIndex.js';
import { crc32, createAssetImport } from '../../public/js/assetPack.js';
import { releaseAssetCache } from '../../public/js/assetCache.js';
import {
  createAssetPartDownloader,
  hasContentHashUrl,
  withPartSha256Url,
} from '../../public/js/assetPartDownload.js';
import { formatDownloaderStatus } from '../../public/js/ui/assetPartDownload.js';
import { addMessages, setLang, setMessages } from '../../shared/i18n.js';

const enc = new TextEncoder();
const bytesOf = (text) => enc.encode(text);
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function set16(view, offset, value) { view.setUint16(offset, value, true); }
function set32(view, offset, value) { view.setUint32(offset, value, true); }

function buildZip(files) {
  const locals = [];
  const cds = [];
  let offset = 0;
  for (const file of files) {
    const name = enc.encode(file.name);
    const raw = file.raw instanceof Uint8Array ? file.raw : bytesOf(String(file.raw ?? ''));
    const crc = crc32(raw);
    const local = new Uint8Array(30 + name.length + raw.length);
    const lv = new DataView(local.buffer);
    set32(lv, 0, 0x04034b50);
    set16(lv, 4, 20);
    set16(lv, 6, 0x800);
    set16(lv, 8, 0);
    set32(lv, 14, crc);
    set32(lv, 18, raw.length);
    set32(lv, 22, raw.length);
    set16(lv, 26, name.length);
    local.set(name, 30);
    local.set(raw, 30 + name.length);
    locals.push(local);

    const cd = new Uint8Array(46 + name.length);
    const cv = new DataView(cd.buffer);
    set32(cv, 0, 0x02014b50);
    set16(cv, 4, 20);
    set16(cv, 6, 20);
    set16(cv, 8, 0x800);
    set16(cv, 10, 0);
    set32(cv, 16, crc);
    set32(cv, 20, raw.length);
    set32(cv, 24, raw.length);
    set16(cv, 28, name.length);
    set32(cv, 42, offset);
    cd.set(name, 46);
    cds.push(cd);
    offset += local.length;
  }
  const cdStart = offset;
  const cdSize = cds.reduce((n, part) => n + part.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  set32(ev, 0, 0x06054b50);
  set16(ev, 8, files.length);
  set16(ev, 10, files.length);
  set32(ev, 12, cdSize);
  set32(ev, 16, cdStart);
  const out = new Uint8Array(cdStart + cdSize + 22);
  let p = 0;
  for (const part of locals) { out.set(part, p); p += part.length; }
  for (const part of cds) { out.set(part, p); p += part.length; }
  out.set(eocd, p);
  return out;
}

// Multi-store in-memory Cache Storage modelled after test/ui/asset-import.test.js.
function memoryCaches() {
  const stores = new Map();
  const getStore = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    return stores.get(name);
  };
  const caches = {
    async open(name) {
      const store = getStore(name);
      return {
        async put(url, response) {
          store.set(String(url), {
            bytes: new Uint8Array(await response.arrayBuffer()),
            type: response.headers.get('content-type'),
          });
        },
        async match(url) {
          const hit = store.get(String(url));
          return hit ? new Response(hit.bytes.slice(), { headers: { 'content-type': hit.type || 'application/octet-stream' } }) : undefined;
        },
        async keys() {
          return [...store.keys()].map((url) => ({ url }));
        },
        async delete(url) {
          return store.delete(String(url));
        },
      };
    },
    async keys() { return [...stores.keys()]; },
    async delete(name) { return stores.delete(name); },
  };
  return { caches, stores };
}

function memoryStorage() {
  const data = new Map();
  return {
    data,
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(k, String(v)); },
    removeItem: (k) => { data.delete(k); },
  };
}

function pngChunk(type, data) {
  const chunk = new Uint8Array(4 + 4 + data.length + 4);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length, false);
  chunk.set(enc.encode(type), 4);
  chunk.set(data, 8);
  view.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)), false);
  return chunk;
}

function makeValidPng(label) {
  const sig = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = new Uint8Array(13);
  const iv = new DataView(ihdrData.buffer);
  iv.setUint32(0, 1, false);
  iv.setUint32(4, 1, false);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 6; // RGBA
  const ihdr = pngChunk('IHDR', ihdrData);
  const idat = pngChunk('IDAT', zlib.deflateSync(Uint8Array.from([0, 0, 0, 0, 255])));
  const text = pngChunk('tEXt', enc.encode(`Comment\0${label}`));
  const iend = pngChunk('IEND', new Uint8Array(0));
  const out = new Uint8Array(sig.length + ihdr.length + idat.length + text.length + iend.length);
  let p = 0;
  for (const part of [sig, ihdr, idat, text, iend]) { out.set(part, p); p += part.length; }
  return out;
}

function makePartFixture(version = '0.4.1') {
  const pngA = makeValidPng('a-v1');
  const pngBv1 = makeValidPng('b-v1');
  const pngBv2 = makeValidPng('b-v2-updated');
  const pathA = `/assets/~${hash16(pngA)}/a.png`;
  const pathBv1 = `/assets/~${hash16(pngBv1)}/b.png`;
  const pathBv2 = `/assets/~${hash16(pngBv2)}/b.png`;

  const zip001 = buildZip([{ name: `public${pathA}`, raw: pngA }]);
  const zip002v1 = buildZip([{ name: `public${pathBv1}`, raw: pngBv1 }]);
  const zip002v2 = buildZip([{ name: `public${pathBv2}`, raw: pngBv2 }]);

  const sha001 = sha256Hex(zip001);
  const sha002v1 = sha256Hex(zip002v1);
  const sha002v2 = sha256Hex(zip002v2);

  const assetsV1 = { chars: { op1: { avatar: pathA } }, ui: { panel: pathBv1 } };
  const assetsV2 = { chars: { op1: { avatar: pathA } }, ui: { panel: pathBv2 } };

  const manifestV1 = {
    schemaVersion: 1,
    version,
    parts: [
      { id: '001', url: `https://gitee.com/CrimsonAishia/stronghold-protocol/releases/download/assets-v${version}/assets-001.zip?sha256=${sha001}`, bytes: zip001.byteLength, sha256: sha001 },
      { id: '002', url: `https://gitee.com/CrimsonAishia/stronghold-protocol/releases/download/assets-v${version}/assets-002.zip?sha256=${sha002v1}`, bytes: zip002v1.byteLength, sha256: sha002v1 },
    ],
  };
  const manifestV2UnhashedUrl = {
    schemaVersion: 1,
    version,
    parts: [
      { id: '001', url: `https://gitee.com/CrimsonAishia/stronghold-protocol/releases/download/assets-v${version}/assets-001.zip?sha256=${sha001}`, bytes: zip001.byteLength, sha256: sha001 },
      // Intentionally omit ?sha256= to verify client appends it in downloadStream
      { id: '002', url: `https://gitee.com/CrimsonAishia/stronghold-protocol/releases/download/assets-v${version}/assets-002.zip`, bytes: zip002v2.byteLength, sha256: sha002v2 },
    ],
  };

  return { zip001, zip002v1, zip002v2, sha001, sha002v1, sha002v2, assetsV1, assetsV2, manifestV1, manifestV2UnhashedUrl };
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('waitFor timed out');
}

test('withPartSha256Url and hasContentHashUrl handle hashed and unhashed URLs', () => {
  const sha = 'a'.repeat(64);
  assert.equal(hasContentHashUrl(`https://gitee.com/x/assets-001.zip?sha256=${sha}`), true);
  assert.equal(hasContentHashUrl('https://gitee.com/x/assets-001.zip'), false);
  assert.equal(withPartSha256Url('https://gitee.com/x/assets-001.zip', sha), `https://gitee.com/x/assets-001.zip?sha256=${sha}`);
  assert.equal(withPartSha256Url(`/api/x.zip?sha256=${sha}`, 'b'.repeat(64)), `/api/x.zip?sha256=${'b'.repeat(64)}`);
});

test('first-time uninstalled check() never triggers automatic download', async () => {
  const fx = makePartFixture();
  const mem = memoryCaches();
  const storage = memoryStorage();
  const fetched = [];

  const downloader = createAssetPartDownloader({
    version: '0.4.1',
    caches: mem.caches,
    storage,
    fetch: async (url, opts) => {
      fetched.push({ url, cache: opts?.cache });
      if (url === '/api/asset-part/hosted') return Response.json({ complete: false, status: 'incomplete' });
      if (url === '/data/assets.json') return Response.json(fx.assetsV1);
      if (url === '/data/local-assets.json' || url === '/data/local-fx.json') return new Response('', { status: 404 });
      if (url === '/api/asset-part/manifest') return Response.json(fx.manifestV1);
      return new Response('', { status: 404 });
    },
  });

  const state = await downloader.check();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(state.ready, false);
  assert.equal(state.phase, 'idle');
  assert.equal(fetched.some((f) => f.url.includes('assets-001.zip') || f.url.includes('assets-002.zip')), false);
});

test('check() uses no-store for manifest, skips download when unchanged, and auto-updates changed part on installed client', async () => {
  const fx = makePartFixture();
  const mem = memoryCaches();
  const storage = memoryStorage();

  let currentAssets = fx.assetsV1;
  let currentManifest = fx.manifestV1;
  const partDownloads = [];
  const manifestCalls = [];

  const makeFetch = () => async (url, opts) => {
    if (url.startsWith('/api/asset-part/manifest')) {
      manifestCalls.push({ url, cache: opts?.cache });
      return Response.json(currentManifest);
    }
    if (url === '/data/assets.json') return Response.json(currentAssets);
    if (url === '/data/local-assets.json' || url === '/data/local-fx.json') return new Response('', { status: 404 });
    if (url.startsWith('/api/asset-part/stream?url=')) {
      const inner = decodeURIComponent(url.slice('/api/asset-part/stream?url='.length));
      partDownloads.push({ url, inner, cache: opts?.cache });
      if (inner.includes('assets-001.zip')) return new Response(fx.zip001, { status: 200 });
      if (inner.includes('assets-002.zip')) {
        return new Response(currentManifest === fx.manifestV1 ? fx.zip002v1 : fx.zip002v2, { status: 200 });
      }
    }
    return new Response('', { status: 404 });
  };

  // Initial manual install
  const installer = createAssetPartDownloader({ version: '0.4.1', caches: mem.caches, storage, fetch: makeFetch() });
  await installer.start();
  assert.equal(installer.get().phase, 'complete');
  assert.equal(installer.get().ready, true);
  const initialIdentity = installer.get().credential.partsIdentity;
  assert.equal(partDownloads.length, 2);
  assert.ok(manifestCalls.every((c) => c.cache === 'no-store'));

  // Reload with unchanged manifest: check() must NOT trigger any part download
  partDownloads.length = 0;
  manifestCalls.length = 0;
  const checkerNoChange = createAssetPartDownloader({ version: '0.4.1', caches: mem.caches, storage, fetch: makeFetch() });
  await checkerNoChange.check();
  await waitFor(() => manifestCalls.length >= 1);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(manifestCalls[0].cache, 'no-store');
  assert.equal(partDownloads.length, 0);
  assert.equal(checkerNoChange.get().ready, true);
  assert.equal(checkerNoChange.get().phase, 'complete');

  // Same-version manifest updates part 002 (without hash query in manifest URL)
  currentAssets = fx.assetsV2;
  currentManifest = fx.manifestV2UnhashedUrl;
  partDownloads.length = 0;

  const events = [];
  const updater = createAssetPartDownloader({
    version: '0.4.1',
    caches: mem.caches,
    storage,
    fetch: makeFetch(),
    onEvent: (ev) => events.push(ev),
  });
  await updater.check();
  await waitFor(() => updater.get().credential?.partsIdentity && updater.get().credential.partsIdentity !== initialIdentity);

  // Unchanged 001 was reused; only 002 downloaded, and ?sha256= was appended automatically
  assert.equal(partDownloads.length, 1);
  assert.ok(partDownloads[0].inner.includes(`assets-002.zip?sha256=${fx.sha002v2}`));
  assert.equal(updater.get().ready, true);
  assert.equal(updater.get().phase, 'complete');
  assert.ok(events.some((e) => e.type === 'background_update_detected'));
});

test('migrated local ready branch (no initial credential) also triggers background verify and auto-updates', async () => {
  const fx = makePartFixture();
  const mem = memoryCaches();
  const storage = memoryStorage();

  let currentAssets = fx.assetsV1;
  let currentManifest = fx.manifestV1;
  const partDownloads = [];

  const makeFetch = () => async (url) => {
    if (url === '/api/asset-part/manifest') return Response.json(currentManifest);
    if (url === '/data/assets.json') return Response.json(currentAssets);
    if (url === '/data/local-assets.json' || url === '/data/local-fx.json') return new Response('', { status: 404 });
    if (url.startsWith('/api/asset-part/stream?url=')) {
      const inner = decodeURIComponent(url.slice('/api/asset-part/stream?url='.length));
      partDownloads.push(inner);
      if (inner.includes('assets-001.zip')) return new Response(fx.zip001, { status: 200 });
      if (inner.includes('assets-002.zip')) {
        return new Response(currentManifest === fx.manifestV1 ? fx.zip002v1 : fx.zip002v2, { status: 200 });
      }
    }
    return new Response('', { status: 404 });
  };

  // Install v1, then delete credential to simulate legacy/migrated local install
  const installer = createAssetPartDownloader({ version: '0.4.1', caches: mem.caches, storage, fetch: makeFetch() });
  await installer.start();
  const oldIdentity = installer.get().credential.partsIdentity;
  const impCache = await mem.caches.open('sp-imported-assets-v1');
  await impCache.delete('/sp-asset-credential-0.4.1.json');
  storage.removeItem('sp_asset_credential_v0.4.1');

  // Update remote manifest to v2
  currentAssets = fx.assetsV2;
  currentManifest = fx.manifestV2UnhashedUrl;
  partDownloads.length = 0;

  const migrated = createAssetPartDownloader({ version: '0.4.1', caches: mem.caches, storage, fetch: makeFetch() });
  const checkState = await migrated.check();
  assert.equal(checkState.ready, true);

  await waitFor(() => migrated.get().credential?.partsIdentity && migrated.get().credential.partsIdentity !== oldIdentity);
  assert.equal(partDownloads.length, 1);
  assert.ok(partDownloads[0].includes('assets-002.zip'));
});

test('autoUpdate: false disables automatic start and preserves prompt behavior', async () => {
  const fx = makePartFixture();
  const mem = memoryCaches();
  const storage = memoryStorage();
  let currentAssets = fx.assetsV1;
  let currentManifest = fx.manifestV1;
  const partDownloads = [];

  const makeFetch = () => async (url) => {
    if (url === '/api/asset-part/manifest') return Response.json(currentManifest);
    if (url === '/data/assets.json') return Response.json(currentAssets);
    if (url === '/data/local-assets.json' || url === '/data/local-fx.json') return new Response('', { status: 404 });
    if (url.startsWith('/api/asset-part/stream?url=')) {
      partDownloads.push(url);
      return new Response(url.includes('assets-001.zip') ? fx.zip001 : fx.zip002v1, { status: 200 });
    }
    return new Response('', { status: 404 });
  };

  const installer = createAssetPartDownloader({ version: '0.4.1', caches: mem.caches, storage, fetch: makeFetch() });
  await installer.start();

  currentAssets = fx.assetsV2;
  currentManifest = fx.manifestV2UnhashedUrl;
  partDownloads.length = 0;

  const promptOnly = createAssetPartDownloader({
    version: '0.4.1',
    caches: mem.caches,
    storage,
    autoUpdate: false,
    fetch: makeFetch(),
  });
  await promptOnly.check();
  await waitFor(() => promptOnly.get().phase === 'idle');
  assert.equal(partDownloads.length, 0);
  assert.match(promptOnly.get().statusText, /同版本素材更新/);
});

test('mid-update network or release-window failure preserves intact original records, credential, and ready state', async () => {
  const fx = makePartFixture();
  const mem = memoryCaches();
  const storage = memoryStorage();

  let currentAssets = fx.assetsV1;
  let currentManifest = fx.manifestV1;
  let breakPartDownload = false;

  const makeFetch = () => async (url) => {
    if (url === '/api/asset-part/manifest') return Response.json(currentManifest);
    if (url === '/data/assets.json') return Response.json(currentAssets);
    if (url === '/data/local-assets.json' || url === '/data/local-fx.json') return new Response('', { status: 404 });
    if (url.startsWith('/api/asset-part/stream?url=')) {
      const inner = decodeURIComponent(url.slice('/api/asset-part/stream?url='.length));
      if (breakPartDownload && inner.includes('assets-002.zip')) {
        return new Response('not found', { status: 404 });
      }
      if (inner.includes('assets-001.zip')) return new Response(fx.zip001, { status: 200 });
      if (inner.includes('assets-002.zip')) return new Response(fx.zip002v1, { status: 200 });
    }
    return new Response('', { status: 404 });
  };

  const installer = createAssetPartDownloader({ version: '0.4.1', caches: mem.caches, storage, fetch: makeFetch() });
  await installer.start();
  const originalCred = installer.get().credential;

  // Simulate release window: manifest points to v2, part 002 returns 404
  currentAssets = fx.assetsV2;
  currentManifest = fx.manifestV2UnhashedUrl;
  breakPartDownload = true;

  const events = [];
  const bgUpdater = createAssetPartDownloader({
    version: '0.4.1',
    caches: mem.caches,
    storage,
    fetch: makeFetch(),
    onEvent: (ev) => events.push(ev),
  });
  await bgUpdater.check();
  await waitFor(() => events.some((e) => e.type === 'background_update_failed'));

  // Intact install preserved: ready=true, phase='complete', original records & credential intact
  assert.equal(bgUpdater.get().ready, true);
  assert.equal(bgUpdater.get().phase, 'complete');
  assert.equal(storage.getItem('sp_assets_ready_v0.4.1'), '1');

  const impCache = await mem.caches.open('sp-imported-assets-v1');
  const savedRecords = await (await impCache.match('/sp-asset-parts-0.4.1.json')).json();
  const savedCred = await (await impCache.match('/sp-asset-credential-0.4.1.json')).json();
  assert.deepEqual(savedRecords.__parts, [
    { id: '001', sha256: fx.sha001 },
    { id: '002', sha256: fx.sha002v1 },
  ]);
  assert.equal(savedCred.partsIdentity, originalCred.partsIdentity);

  // Manual start() failing mid-update must ALSO preserve original records & ready=true
  await bgUpdater.start();
  assert.equal(bgUpdater.get().ready, true);
  assert.equal(bgUpdater.get().phase, 'error');
  const recordsAfterManualFail = await (await impCache.match('/sp-asset-parts-0.4.1.json')).json();
  assert.deepEqual(recordsAfterManualFail.__parts, [
    { id: '001', sha256: fx.sha001 },
    { id: '002', sha256: fx.sha002v1 },
  ]);
});

test('concurrent check() calls do not trigger duplicate auto-updates or abort the active update', async () => {
  const fx = makePartFixture();
  const mem = memoryCaches();
  const storage = memoryStorage();
  let currentAssets = fx.assetsV1;
  let currentManifest = fx.manifestV1;
  let part2Fetches = 0;

  const makeFetch = () => async (url) => {
    if (url === '/api/asset-part/manifest') return Response.json(currentManifest);
    if (url === '/data/assets.json') return Response.json(currentAssets);
    if (url === '/data/local-assets.json' || url === '/data/local-fx.json') return new Response('', { status: 404 });
    if (url.startsWith('/api/asset-part/stream?url=')) {
      const inner = decodeURIComponent(url.slice('/api/asset-part/stream?url='.length));
      if (inner.includes('assets-001.zip')) return new Response(fx.zip001, { status: 200 });
      if (inner.includes('assets-002.zip')) {
        if (currentManifest === fx.manifestV2UnhashedUrl) part2Fetches++;
        await new Promise((resolve) => setTimeout(resolve, 25));
        return new Response(currentManifest === fx.manifestV1 ? fx.zip002v1 : fx.zip002v2, { status: 200 });
      }
    }
    return new Response('', { status: 404 });
  };

  const installer = createAssetPartDownloader({ version: '0.4.1', caches: mem.caches, storage, fetch: makeFetch() });
  await installer.start();
  const oldIdentity = installer.get().credential.partsIdentity;

  currentAssets = fx.assetsV2;
  currentManifest = fx.manifestV2UnhashedUrl;

  const updater = createAssetPartDownloader({ version: '0.4.1', caches: mem.caches, storage, fetch: makeFetch() });
  await Promise.all([updater.check(), updater.check(), updater.check()]);
  await waitFor(() => updater.get().credential?.partsIdentity && updater.get().credential.partsIdentity !== oldIdentity);
  await updater.check();
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(part2Fetches, 1);
  assert.equal(updater.get().ready, true);
  assert.equal(updater.get().phase, 'complete');
});

test('installed client ignores stale:true manifest with different SHA and survives 404/offline without clearing install', async () => {
  const fx = makePartFixture();
  const mem = memoryCaches();
  const storage = memoryStorage();

  let serverMode = 'v1';
  const manifestCalls = [];
  const partDownloads = [];

  const makeFetch = () => async (url, opts) => {
    if (url.startsWith('/api/asset-part/manifest') || url === '/data/asset-manifest.json' || url.endsWith('/manifest.json')) {
      manifestCalls.push({ url, mode: serverMode, cache: opts?.cache });
      if (serverMode === 'offline') throw new TypeError('Failed to fetch');
      if (serverMode === '404') return new Response('', { status: 404 });
      if (serverMode === 'stale_diff') {
        return Response.json({ ...fx.manifestV2UnhashedUrl, stale: true }, { headers: { 'X-Asset-Manifest-Stale': '1' } });
      }
      return Response.json(fx.manifestV1);
    }
    if (url === '/data/assets.json') {
      if (serverMode === 'offline') throw new TypeError('Failed to fetch');
      if (serverMode === '404') return new Response('', { status: 404 });
      return Response.json(fx.assetsV1);
    }
    if (url === '/data/local-assets.json' || url === '/data/local-fx.json') return new Response('', { status: 404 });
    if (url.startsWith('/api/asset-part/stream?url=')) {
      const inner = decodeURIComponent(url.slice('/api/asset-part/stream?url='.length));
      partDownloads.push(inner);
      if (inner.includes('assets-001.zip')) return new Response(fx.zip001, { status: 200 });
      if (inner.includes('assets-002.zip')) return new Response(fx.zip002v1, { status: 200 });
    }
    return new Response('', { status: 404 });
  };

  // Full install from real split ZIPs into in-memory CacheStorage
  const installer = createAssetPartDownloader({ version: '0.4.1', caches: mem.caches, storage, fetch: makeFetch() });
  await installer.start();
  assert.equal(installer.get().ready, true);
  assert.equal(installer.get().phase, 'complete');
  const originalCred = installer.get().credential;
  assert.ok(originalCred?.partsIdentity);

  const impCache = await mem.caches.open('sp-imported-assets-v1');
  const relCache = await mem.caches.open(releaseAssetCache('0.4.1'));
  const initialRecords = await (await impCache.match('/sp-asset-parts-0.4.1.json')).json();
  const assetCache = initialRecords['001'].paths?.length ? impCache : relCache;
  const importedAssetPath = initialRecords['001'].paths?.[0] || initialRecords['001'].releasePaths?.[0];
  assert.ok(importedAssetPath, 'expected real imported asset path recorded from zip');

  const assertIntactInstall = async (downloader) => {
    assert.equal(partDownloads.length, 0);
    assert.equal(downloader.get().ready, true);
    assert.equal(downloader.get().phase, 'complete');
    assert.equal(storage.getItem('sp_assets_ready_v0.4.1'), '1');
    assert.ok(storage.getItem('sp_asset_credential_v0.4.1'));
    const savedCred = await (await impCache.match('/sp-asset-credential-0.4.1.json')).json();
    const savedRecords = await (await impCache.match('/sp-asset-parts-0.4.1.json')).json();
    assert.equal(savedCred.partsIdentity, originalCred.partsIdentity);
    assert.deepEqual(savedRecords.__parts, [
      { id: '001', sha256: fx.sha001 },
      { id: '002', sha256: fx.sha002v1 },
    ]);
    assert.ok(await assetCache.match(importedAssetPath));
  };

  // 1. stale:true manifest with different SHA must NOT start download, clear credential/ready, or downgrade
  serverMode = 'stale_diff';
  partDownloads.length = 0;
  manifestCalls.length = 0;
  const staleEvents = [];
  const staleChecker = createAssetPartDownloader({
    version: '0.4.1',
    caches: mem.caches,
    storage,
    fetch: makeFetch(),
    onEvent: (ev) => staleEvents.push(ev),
  });
  await staleChecker.check();
  await waitFor(() => manifestCalls.length >= 1);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(staleEvents.some((e) => e.type === 'background_update_detected'), false);
  await assertIntactInstall(staleChecker);

  // 2. Temporary 404 on manifest/assets endpoints must preserve intact install
  serverMode = '404';
  manifestCalls.length = 0;
  const checker404 = createAssetPartDownloader({ version: '0.4.1', caches: mem.caches, storage, fetch: makeFetch() });
  await checker404.check();
  await waitFor(() => manifestCalls.length >= 3);
  await new Promise((resolve) => setTimeout(resolve, 40));
  await assertIntactInstall(checker404);

  // 3. Offline network errors must preserve intact install
  serverMode = 'offline';
  manifestCalls.length = 0;
  const checkerOffline = createAssetPartDownloader({ version: '0.4.1', caches: mem.caches, storage, fetch: makeFetch() });
  await checkerOffline.check();
  await waitFor(() => manifestCalls.length >= 3);
  await new Promise((resolve) => setTimeout(resolve, 40));
  await assertIntactInstall(checkerOffline);
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMultiPartFixture(count = 4, version = '0.4.1') {
  const parts = [];
  const zips = new Map();
  const assetsDoc = { chars: {} };
  for (let i = 1; i <= count; i++) {
    const id = String(i).padStart(3, '0');
    const png = makeValidPng(`multi-part-${id}`);
    const assetPath = `/assets/~${hash16(png)}/part-${id}.png`;
    const zip = buildZip([{ name: `public/assets/part-${id}.png`, raw: png }]);
    const sha256 = sha256Hex(zip);
    assetsDoc.chars[`op${i}`] = { avatar: assetPath };
    zips.set(id, { zip, sha256, assetPath });
    parts.push({
      id,
      url: `https://gitee.com/CrimsonAishia/stronghold-protocol/releases/download/assets-v${version}/assets-${id}.zip?sha256=${sha256}`,
      bytes: zip.byteLength,
      sha256,
    });
  }
  return {
    parts,
    zips,
    assetsDoc,
    manifest: { schemaVersion: 1, version, parts },
  };
}

function makeMultiPartFetch(fx, { onPartRequest } = {}) {
  return async (url) => {
    if (url === '/api/asset-part/manifest') return Response.json(fx.manifest);
    if (url === '/data/assets.json') return Response.json(fx.assetsDoc);
    if (url === '/data/local-assets.json' || url === '/data/local-fx.json') return new Response('', { status: 404 });
    if (url.startsWith('/api/asset-part/stream?url=')) {
      const inner = decodeURIComponent(url.slice('/api/asset-part/stream?url='.length));
      const match = inner.match(/assets-(\d{3})\.zip/);
      if (match) {
        const id = match[1];
        onPartRequest?.(id, inner);
        const entry = fx.zips.get(id);
        if (entry) return new Response(entry.zip, { status: 200 });
      }
    }
    return new Response('', { status: 404 });
  };
}

test('4+ parts under default budget finish all network downloads while part 1 import is blocked at deferred gate', async () => {
  const fx = makeMultiPartFixture(4);
  const mem = memoryCaches();
  const storage = memoryStorage();
  const gate = deferred();
  const part1Path = fx.zips.get('001').assetPath;
  const baseOpen = mem.caches.open.bind(mem.caches);
  let part1ImportHitGate = false;

  const gatedCaches = {
    ...mem.caches,
    async open(name) {
      const cache = await baseOpen(name);
      if (name !== 'sp-imported-assets-v1') return cache;
      return {
        ...cache,
        async put(url, res) {
          if (String(url) === part1Path) {
            part1ImportHitGate = true;
            await gate.promise;
          }
          return cache.put(url, res);
        },
      };
    },
  };

  const downloadedIds = [];
  const snapshots = [];
  const downloader = createAssetPartDownloader({
    version: '0.4.1',
    caches: gatedCaches,
    storage,
    fetch: makeMultiPartFetch(fx, { onPartRequest: (id) => downloadedIds.push(id) }),
    onEvent: (ev) => {
      if (ev.type === 'download_complete' || ev.type === 'import_start' || ev.type === 'import_complete') {
        snapshots.push(ev);
      }
    },
  });

  const runPromise = downloader.start();
  await waitFor(() => part1ImportHitGate);
  await waitFor(() => downloadedIds.length === 4 && snapshots.filter((e) => e.type === 'download_complete').length === 4);

  // While part 1 is still blocked importing, parts 2, 3, and 4 all finished downloading and staging.
  const midState = downloader.get();
  assert.equal(midState.completedParts, 0);
  assert.notEqual(midState.phase, 'complete');
  assert.equal(midState.parts[0].status, 'importing');
  assert.ok(midState.parts[0].importPercent < 100);
  for (const idx of [1, 2, 3]) {
    assert.equal(midState.parts[idx].status, 'waiting_import');
    assert.equal(midState.parts[idx].percent, 100);
    assert.equal(midState.parts[idx].importPercent, 0);
  }
  const stagingStore = mem.stores.get('sp-asset-parts-download-0.4.1');
  assert.equal(stagingStore?.size, 4);

  gate.resolve();
  await runPromise;

  const done = downloader.get();
  assert.equal(done.phase, 'complete');
  assert.equal(done.ready, true);
  assert.equal(done.completedParts, 4);
  assert.deepEqual(downloadedIds.sort(), ['001', '002', '003', '004']);
  assert.equal(stagingStore?.size, 0);
});

test('lowMemory + staging overlaps download and import and finishes all 4 network downloads while part 1 import is blocked', async () => {
  const fx = makeMultiPartFixture(4);
  const mem = memoryCaches();
  const storage = memoryStorage();
  const gate = deferred();
  const part1Path = fx.zips.get('001').assetPath;
  const baseOpen = mem.caches.open.bind(mem.caches);
  let part1Blocked = false;

  const gatedCaches = {
    ...mem.caches,
    async open(name) {
      const cache = await baseOpen(name);
      if (name !== 'sp-imported-assets-v1') return cache;
      return {
        ...cache,
        async put(url, res) {
          if (String(url) === part1Path) {
            part1Blocked = true;
            await gate.promise;
          }
          return cache.put(url, res);
        },
      };
    },
  };

  let inFlightDownloads = 0;
  let maxConcurrentDownloads = 0;
  const completedDownloads = [];
  const downloader = createAssetPartDownloader({
    version: '0.4.1',
    lowMemory: true,
    caches: gatedCaches,
    storage,
    fetch: async (url) => {
      if (url.startsWith('/api/asset-part/stream?url=')) {
        inFlightDownloads++;
        maxConcurrentDownloads = Math.max(maxConcurrentDownloads, inFlightDownloads);
        try {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return await makeMultiPartFetch(fx)(url);
        } finally {
          inFlightDownloads--;
        }
      }
      return makeMultiPartFetch(fx)(url);
    },
    onEvent: (ev) => {
      if (ev.type === 'download_complete') completedDownloads.push(ev);
    },
  });

  const runPromise = downloader.start();
  await waitFor(() => part1Blocked);
  await waitFor(() => completedDownloads.length === 4);

  assert.equal(maxConcurrentDownloads, 1);
  assert.equal(completedDownloads.every((e) => e.staged === true), true);
  assert.equal(downloader.get().completedParts, 0);

  gate.resolve();
  await runPromise;
  assert.equal(downloader.get().phase, 'complete');
  assert.equal(downloader.get().ready, true);
  assert.equal(downloader.get().completedParts, 4);
});

test('without staging cache, memory stays bounded without deadlock (normal and lowMemory)', async () => {
  for (const isLowMem of [false, true]) {
    const fx = makeMultiPartFixture(4);
    const mem = memoryCaches();
    const storage = memoryStorage();
    const gate = deferred();
    const part1Path = fx.zips.get('001').assetPath;
    const baseOpen = mem.caches.open.bind(mem.caches);
    let part1Blocked = false;

    const noStagingCaches = {
      ...mem.caches,
      async open(name) {
        if (String(name).startsWith('sp-asset-parts-download-')) {
          throw new Error('staging unavailable');
        }
        const cache = await baseOpen(name);
        if (name !== 'sp-imported-assets-v1') return cache;
        return {
          ...cache,
          async put(url, res) {
            if (String(url) === part1Path) {
              part1Blocked = true;
              await gate.promise;
            }
            return cache.put(url, res);
          },
        };
      },
    };

    const requestedIds = [];
    const downloader = createAssetPartDownloader({
      version: '0.4.1',
      lowMemory: isLowMem,
      caches: noStagingCaches,
      storage,
      fetch: makeMultiPartFetch(fx, { onPartRequest: (id) => requestedIds.push(id) }),
    });

    const runPromise = downloader.start();
    await waitFor(() => part1Blocked);
    await new Promise((resolve) => setTimeout(resolve, 60));

    // Normal mode caps memory at 2 parts (1 importing + 1 queued); lowMemory caps at 1 part (only part 1).
    assert.equal(requestedIds.length, isLowMem ? 1 : 2);
    assert.equal(downloader.get().completedParts, 0);

    gate.resolve();
    await runPromise;
    assert.equal(downloader.get().phase, 'complete');
    assert.equal(downloader.get().completedParts, 4);
    assert.deepEqual(requestedIds.sort(), ['001', '002', '003', '004']);
  }
});

test('staging quota failure degrades gracefully to bounded memory without deadlock or lost parts', async () => {
  const fx = makeMultiPartFixture(4);
  const mem = memoryCaches();
  const storage = memoryStorage();
  const gate = deferred();
  const part1Path = fx.zips.get('001').assetPath;
  const baseOpen = mem.caches.open.bind(mem.caches);
  let part1Blocked = false;
  let stagingPuts = 0;

  const quotaCaches = {
    ...mem.caches,
    async open(name) {
      const cache = await baseOpen(name);
      if (String(name).startsWith('sp-asset-parts-download-')) {
        return {
          ...cache,
          async put(url, res) {
            stagingPuts++;
            if (stagingPuts >= 2) {
              throw new DOMException('Quota exceeded', 'QuotaExceededError');
            }
            return cache.put(url, res);
          },
        };
      }
      if (name === 'sp-imported-assets-v1') {
        return {
          ...cache,
          async put(url, res) {
            if (String(url) === part1Path) {
              part1Blocked = true;
              await gate.promise;
            }
            return cache.put(url, res);
          },
        };
      }
      return cache;
    },
  };

  const requestedIds = [];
  const downloader = createAssetPartDownloader({
    version: '0.4.1',
    caches: quotaCaches,
    storage,
    fetch: makeMultiPartFetch(fx, { onPartRequest: (id) => requestedIds.push(id) }),
  });

  const runPromise = downloader.start();
  await waitFor(() => part1Blocked);
  await new Promise((resolve) => setTimeout(resolve, 60));

  // Part 1 staged then read for import (1 in mem), part 2 hit quota and fell back in-memory (2 in mem),
  // part 4 must wait until memory frees rather than piling up unboundedly.
  assert.ok(requestedIds.length <= 3, `expected bounded downloads after quota failure, got ${requestedIds.length}`);
  assert.equal(downloader.get().completedParts, 0);

  gate.resolve();
  await runPromise;
  assert.equal(downloader.get().phase, 'complete');
  assert.equal(downloader.get().ready, true);
  assert.equal(downloader.get().completedParts, 4);
  assert.deepEqual(requestedIds.sort(), ['001', '002', '003', '004']);
});

test('pause/resume re-verifies staged ZIPs, discards corrupt staged entry, and reuses valid staged entries', async () => {
  const fx = makeMultiPartFixture(4);
  const mem = memoryCaches();
  const storage = memoryStorage();
  const gate = deferred();
  const part1Path = fx.zips.get('001').assetPath;
  const baseOpen = mem.caches.open.bind(mem.caches);
  let blockPart1 = true;
  let part1Blocked = false;

  const gatedCaches = {
    ...mem.caches,
    async open(name) {
      const cache = await baseOpen(name);
      if (name !== 'sp-imported-assets-v1') return cache;
      return {
        ...cache,
        async put(url, res) {
          if (blockPart1 && String(url) === part1Path) {
            part1Blocked = true;
            await gate.promise;
          }
          return cache.put(url, res);
        },
      };
    },
  };

  const initialDownloads = [];
  const downloader = createAssetPartDownloader({
    version: '0.4.1',
    caches: gatedCaches,
    storage,
    fetch: makeMultiPartFetch(fx, { onPartRequest: (id) => initialDownloads.push(id) }),
  });

  const firstRun = downloader.start();
  await waitFor(() => part1Blocked);
  await waitFor(() => initialDownloads.length === 4);

  downloader.pause();
  blockPart1 = false;
  gate.resolve();
  await firstRun;

  assert.equal(downloader.get().phase, 'paused');
  assert.equal(downloader.get().ready, false);

  // Corrupt part 002 in stagingCache while keeping 003 and 004 intact.
  const stagingStore = mem.stores.get('sp-asset-parts-download-0.4.1');
  const part2Key = [...stagingStore.keys()].find((k) => k.includes('-002-'));
  assert.ok(part2Key, 'expected part 002 in staging cache');
  stagingStore.set(part2Key, { bytes: new Uint8Array([1, 2, 3, 4]), type: 'application/octet-stream' });

  const resumeDownloads = [];
  const resumed = createAssetPartDownloader({
    version: '0.4.1',
    caches: gatedCaches,
    storage,
    fetch: makeMultiPartFetch(fx, { onPartRequest: (id) => resumeDownloads.push(id) }),
  });
  await resumed.resume();

  assert.equal(resumed.get().phase, 'complete');
  assert.equal(resumed.get().ready, true);
  assert.equal(resumed.get().completedParts, 4);
  // Only corrupted 002 (and uncompleted 001 if not committed before pause) were fetched; valid staged 003 & 004 were reused.
  assert.ok(resumeDownloads.includes('002'), 'corrupted staged part 002 must be re-downloaded');
  assert.equal(resumeDownloads.includes('003'), false, 'valid staged part 003 must be reused');
  assert.equal(resumeDownloads.includes('004'), false, 'valid staged part 004 must be reused');
});

test('incomplete async tail writes (records & credential) block completion until fully committed', async () => {
  const fx = makeMultiPartFixture(2);
  const mem = memoryCaches();
  const storage = memoryStorage();
  const recordsGate = deferred();
  const credGate = deferred();
  const baseOpen = mem.caches.open.bind(mem.caches);
  let recordsPutBlocked = false;
  let credPutBlocked = false;
  let blockPart2Records = false;

  const gatedCaches = {
    ...mem.caches,
    async open(name) {
      const cache = await baseOpen(name);
      if (name !== 'sp-imported-assets-v1') return cache;
      return {
        ...cache,
        async put(url, res) {
          const cloned = res.clone ? res.clone() : res;
          if (String(url) === '/sp-asset-parts-0.4.1.json') {
            const txt = await cloned.text();
            const parsed = JSON.parse(txt);
            if (parsed['002'] && !blockPart2Records) {
              blockPart2Records = true;
              recordsPutBlocked = true;
              await recordsGate.promise;
            }
          }
          if (String(url) === '/sp-asset-credential-0.4.1.json') {
            credPutBlocked = true;
            await credGate.promise;
          }
          return cache.put(url, res);
        },
      };
    },
  };

  const downloader = createAssetPartDownloader({
    version: '0.4.1',
    caches: gatedCaches,
    storage,
    fetch: makeMultiPartFetch(fx),
  });

  const runPromise = downloader.start();
  await waitFor(() => recordsPutBlocked);
  const committingState = downloader.get();
  assert.notEqual(committingState.phase, 'complete');
  assert.equal(committingState.ready, false);
  assert.equal(committingState.completedParts, 1);
  assert.equal(committingState.parts[1].stage, 'committing');
  assert.ok(committingState.parts[1].importPercent < 100);

  recordsGate.resolve();
  await waitFor(() => credPutBlocked);
  const finalizingState = downloader.get();
  assert.notEqual(finalizingState.phase, 'complete');
  assert.equal(finalizingState.ready, false);
  assert.equal(finalizingState.completedParts, 2);
  assert.equal(finalizingState.finalizingStage, 'credential');
  assert.match(finalizingState.statusText, /安装凭据/);

  credGate.resolve();
  await runPromise;
  assert.equal(downloader.get().phase, 'complete');
  assert.equal(downloader.get().ready, true);
  assert.equal(downloader.get().parts[1].importPercent, 100);
});

test('emits detailed intermediate stages, accurate manifest counts, and localized UI status text', async (t) => {
  const fx = makeMultiPartFixture(4);
  const mem = memoryCaches();
  const storage = memoryStorage();
  const observed = [];

  t.after(() => {
    setLang('zh');
    setMessages('en', {});
  });

  const downloader = createAssetPartDownloader({
    version: '0.4.1',
    caches: mem.caches,
    storage,
    fetch: makeMultiPartFetch(fx),
  });
  const unsub = downloader.subscribe((snap) => observed.push(snap));
  await downloader.start();
  unsub();

  const stages = new Set();
  const manifestSnapshots = [];
  const lastImportPctByPart = new Map();
  const stageHistoryByPart = new Map();
  for (const s of observed) {
    for (const p of s.parts) {
      stages.add(p.stage);
      const prevPct = lastImportPctByPart.get(p.id) ?? 0;
      assert.ok(
        (p.importPercent ?? 0) >= prevPct,
        `part ${p.id} importPercent regressed from ${prevPct} to ${p.importPercent} at stage ${p.stage}`,
      );
      lastImportPctByPart.set(p.id, p.importPercent ?? 0);
      const hist = stageHistoryByPart.get(p.id) || [];
      if (hist[hist.length - 1] !== p.stage) hist.push(p.stage);
      stageHistoryByPart.set(p.id, hist);
      if (p.status === 'importing' && p.stage !== 'completed') {
        assert.ok(p.importPercent < 100, `importPercent must stay < 100 during ${p.stage}, got ${p.importPercent}`);
      }
    }
    if (s.importProgress?.stage === 'manifest') {
      manifestSnapshots.push(s);
    }
  }

  for (const expectedStage of ['downloading', 'verifying', 'waiting_import', 'reading_zip', 'extracting', 'manifest_prepare', 'manifest', 'saving_cache', 'committing', 'completed']) {
    assert.ok(stages.has(expectedStage), `expected observed stage "${expectedStage}", got: ${[...stages].join(', ')}`);
  }
  for (const [partId, hist] of stageHistoryByPart.entries()) {
    const savingIdx = hist.indexOf('saving_cache');
    assert.ok(savingIdx >= 0, `part ${partId} must reach saving_cache`);
    assert.equal(hist.slice(savingIdx + 1).includes('manifest'), false, `part ${partId} must not regress to manifest after saving_cache: ${hist.join(' -> ')}`);
    assert.equal(hist.at(-1), 'completed');
  }
  assert.ok(manifestSnapshots.some((s) => s.importProgress.total > 0 && /（\d+ \/ \d+ 个文件）/.test(s.statusText)));

  // Verify UI status formatter in both Chinese and English packs
  const sampleManifestState = manifestSnapshots.find((s) => s.importProgress.total > 0);
  assert.match(formatDownloaderStatus(sampleManifestState), /正在校验清单与写入缓存（\d+ \/ \d+ 个文件）/);
  addMessages('en', {
    '分包 #{index}：正在校验清单与写入缓存（{done} / {total} 个文件）': 'Part #{index}: verifying manifest and caching ({done} / {total} files)',
  });
  setLang('en');
  assert.match(formatDownloaderStatus(sampleManifestState), /Part #\d+: verifying manifest and caching \(\d+ \/ \d+ files\)/);
});

test('createAssetImport cancelled during addImportedPaths never emits phase complete', async () => {
  const fx = makeMultiPartFixture(1);
  const mem = memoryCaches();
  const baseOpen = mem.caches.open.bind(mem.caches);
  const indexGate = deferred();
  let hitIndexPut = false;

  const gatedCaches = {
    ...mem.caches,
    async open(name) {
      const cache = await baseOpen(name);
      if (name !== 'sp-imported-assets-v1') return cache;
      return {
        ...cache,
        async put(url, res) {
          if (String(url) === '/sp-imported-index.json') {
            hitIndexPut = true;
            await indexGate.promise;
          }
          return cache.put(url, res);
        },
      };
    },
  };

  const phases = [];
  const imp = createAssetImport({
    fetch: makeMultiPartFetch(fx),
    caches: gatedCaches,
  });
  const unsub = imp.subscribe((s) => phases.push(s.phase));
  const run = imp.start({ type: 'zip', data: fx.zips.get('001').zip });
  await waitFor(() => hitIndexPut);
  imp.cancel();
  indexGate.resolve();
  await run;
  unsub();

  assert.equal(imp.get().phase, 'cancelled');
  assert.equal(phases.includes('complete'), false);
});
