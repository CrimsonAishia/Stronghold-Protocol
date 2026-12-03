import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  createAssetDistribution,
  hasContentHashUrl,
  isAllowedDownloadUrl,
  isValidAssetManifest,
} from '../server/http/assetDistribution.js';
import { APP_VERSION } from '../shared/constants.js';

function makeManifest(version = APP_VERSION, hexChar = 'a', extraMeta = true) {
  const partSha = hexChar.repeat(64);
  const metaSha = (hexChar === 'a' ? 'b' : 'c').repeat(64);
  const base = `https://gitee.com/CrimsonAishia/stronghold-protocol/releases/download/assets-v${version}`;
  return {
    schemaVersion: 1,
    version,
    parts: [
      {
        id: '001',
        url: `${base}/assets-001.zip?sha256=${partSha}`,
        bytes: 1024,
        sha256: partSha,
      },
    ],
    ...(extraMeta ? {
      metadata: [
        {
          name: 'assets.json',
          url: `${base}/assets.json?sha256=${metaSha}`,
          bytes: 256,
          sha256: metaSha,
        },
      ],
    } : {}),
  };
}

function mockRes() {
  const headers = new Map();
  const chunks = [];
  const listeners = new Map();
  const res = {
    statusCode: 0,
    headersSent: false,
    writableEnded: false,
    setHeader(name, value) {
      headers.set(String(name).toLowerCase(), String(value));
    },
    writeHead(status, hdrs = {}) {
      res.statusCode = status;
      res.headersSent = true;
      for (const [k, v] of Object.entries(hdrs)) {
        headers.set(String(k).toLowerCase(), String(v));
      }
    },
    write(chunk) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    },
    end(chunk) {
      if (chunk !== undefined) res.write(chunk);
      res.writableEnded = true;
    },
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
    },
    off(ev, fn) {
      listeners.get(ev)?.delete(fn);
    },
    removeListener(ev, fn) {
      listeners.get(ev)?.delete(fn);
    },
    header(name) {
      return headers.get(String(name).toLowerCase());
    },
    bodyText() {
      return Buffer.concat(chunks).toString('utf8');
    },
  };
  return res;
}

const req = { method: 'GET' };

test('cold start ignores disk cache mtime, fetches upstream with no-store, writes atomically, and enforces short TTL', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sp-asset-dist-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cacheFile = path.join(dir, 'asset-manifest.json');

  const diskManifest = makeManifest(APP_VERSION, 'a');
  const remoteManifest = makeManifest(APP_VERSION, 'd');
  await fs.writeFile(cacheFile, JSON.stringify(diskManifest), 'utf8');

  let clock = 1000;
  const fetches = [];
  const dist = createAssetDistribution({
    cacheFile,
    ttlMs: 5000,
    now: () => clock,
    fetch: async (url, opts) => {
      fetches.push({ url, cache: opts?.cache });
      return new Response(JSON.stringify(remoteManifest), { status: 200 });
    },
  });

  // Cold start must NOT trust disk cache even though it was just written
  const res1 = mockRes();
  await dist.handleAssetManifest(req, res1);
  assert.equal(res1.statusCode, 200);
  assert.equal(res1.header('cache-control'), 'no-store');
  assert.equal(res1.header('x-asset-manifest-stale'), undefined);
  assert.deepEqual(JSON.parse(res1.bodyText()), remoteManifest);
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0].url, `https://gitee.com/CrimsonAishia/stronghold-protocol/releases/download/assets-v${APP_VERSION}/manifest.json`);
  assert.equal(fetches[0].cache, 'no-store');

  // Verify atomic write persisted the fresh manifest with no leftover .tmp files
  const entries = await fs.readdir(dir);
  assert.deepEqual(entries, ['asset-manifest.json']);
  assert.deepEqual(JSON.parse(await fs.readFile(cacheFile, 'utf8')), remoteManifest);

  // Within TTL: serves memory without upstream fetch
  clock += 2000;
  const res2 = mockRes();
  await dist.handleAssetManifest(req, res2);
  assert.equal(res2.statusCode, 200);
  assert.equal(fetches.length, 1);

  // Past TTL: refreshes from upstream
  clock += 4000;
  const res3 = mockRes();
  await dist.handleAssetManifest(req, res3);
  assert.equal(res3.statusCode, 200);
  assert.equal(fetches.length, 2);
});

test('coalesces concurrent upstream fetches into a single request', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sp-asset-dist-coal-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const remoteManifest = makeManifest(APP_VERSION, 'e');

  let fetchCalls = 0;
  let releaseFetch;
  const gate = new Promise((resolve) => { releaseFetch = resolve; });
  const dist = createAssetDistribution({
    cacheFile: path.join(dir, 'asset-manifest.json'),
    fetch: async () => {
      fetchCalls++;
      await gate;
      return new Response(JSON.stringify(remoteManifest), { status: 200 });
    },
  });

  const responses = Array.from({ length: 5 }, () => mockRes());
  const pending = responses.map((res) => dist.handleAssetManifest(req, res));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(fetchCalls, 1);
  releaseFetch();
  await Promise.all(pending);

  for (const res of responses) {
    assert.equal(res.statusCode, 200);
    assert.deepEqual(JSON.parse(res.bodyText()), remoteManifest);
  }
});

test('stale fallback on timeout or upstream error preserves matching version cache without overwriting memory', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sp-asset-dist-stale-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cacheFile = path.join(dir, 'asset-manifest.json');
  const validV = makeManifest(APP_VERSION, 'a');
  await fs.writeFile(cacheFile, JSON.stringify(validV), 'utf8');

  // 1. Cold start timeout falls back to valid matching disk cache and marks stale
  const timeoutDist = createAssetDistribution({
    cacheFile,
    timeoutMs: 25,
    fetch: (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    }),
  });
  const resTimeout = mockRes();
  await timeoutDist.handleAssetManifest(req, resTimeout);
  assert.equal(resTimeout.statusCode, 200);
  assert.equal(resTimeout.header('cache-control'), 'no-store');
  assert.equal(resTimeout.header('x-asset-manifest-stale'), '1');
  const bodyTimeout = JSON.parse(resTimeout.bodyText());
  assert.equal(bodyTimeout.stale, true);
  assert.equal(bodyTimeout.parts[0].sha256, 'a'.repeat(64));

  // 2. Expired or version-mismatched upstream response must NOT overwrite valid memory cache
  let clock = 1000;
  let phase = 'good';
  const goodV = makeManifest(APP_VERSION, 'f');
  const wrongV = makeManifest('0.0.1-wrong', '9');
  const memDist = createAssetDistribution({
    cacheFile,
    ttlMs: 1000,
    now: () => clock,
    fetch: async () => {
      if (phase === 'good') return new Response(JSON.stringify(goodV), { status: 200 });
      if (phase === 'wrong-version') return new Response(JSON.stringify(wrongV), { status: 200 });
      return new Response('unavailable', { status: 503 });
    },
  });

  const r1 = mockRes();
  await memDist.handleAssetManifest(req, r1);
  assert.equal(r1.statusCode, 200);
  assert.equal(JSON.parse(r1.bodyText()).parts[0].sha256, 'f'.repeat(64));

  clock += 2000;
  phase = 'wrong-version';
  const r2 = mockRes();
  await memDist.handleAssetManifest(req, r2);
  assert.equal(r2.statusCode, 200);
  assert.equal(r2.header('x-asset-manifest-stale'), '1');
  const b2 = JSON.parse(r2.bodyText());
  assert.equal(b2.stale, true);
  assert.equal(b2.version, APP_VERSION);
  assert.equal(b2.parts[0].sha256, 'f'.repeat(64));

  // Subsequent 503 still falls back to intact 'f' memory cache
  phase = 'down';
  const r3 = mockRes();
  await memDist.handleAssetManifest(req, r3);
  assert.equal(r3.statusCode, 200);
  assert.equal(JSON.parse(r3.bodyText()).parts[0].sha256, 'f'.repeat(64));
});

test('rejects mismatched version on cold start disk cache and invalid manifest metadata', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sp-asset-dist-ver-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cacheFile = path.join(dir, 'asset-manifest.json');

  // Disk has another version -> must NOT be used as fallback
  await fs.writeFile(cacheFile, JSON.stringify(makeManifest('0.0.9-old', 'a')), 'utf8');
  const dist = createAssetDistribution({
    cacheFile,
    fetch: async () => new Response('err', { status: 502 }),
  });
  const res = mockRes();
  await dist.handleAssetManifest(req, res);
  assert.equal(res.statusCode, 502);

  assert.equal(isValidAssetManifest({ schemaVersion: 1, version: APP_VERSION, parts: [] }, APP_VERSION), false);
  const badMeta = makeManifest(APP_VERSION, 'a');
  badMeta.metadata[0].name = '../evil.json';
  assert.equal(isValidAssetManifest(badMeta, APP_VERSION), false);
  const badUrl = makeManifest(APP_VERSION, 'a');
  badUrl.parts[0].url = 'https://evil.example/assets-001.zip';
  assert.equal(isValidAssetManifest(badUrl, APP_VERSION), false);
  assert.equal(isAllowedDownloadUrl('https://gitee.com/CrimsonAishia/a.zip'), true);
  assert.equal(isAllowedDownloadUrl('http://gitee.com/CrimsonAishia/a.zip'), false);
});

test('handleAssetStream sets immutable only for content-hashed URLs and no-store otherwise', async () => {
  const fetchCalls = [];
  const dist = createAssetDistribution({
    fetch: async (url, opts) => {
      fetchCalls.push({ url, cache: opts?.cache });
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'content-type': 'application/zip', 'content-length': '3' },
      });
    },
  });

  const hashedUrl = `https://gitee.com/CrimsonAishia/stronghold-protocol/releases/download/assets-v0.4.1/assets-001.zip?sha256=${'a'.repeat(64)}`;
  assert.equal(hasContentHashUrl(hashedUrl), true);
  const resHashed = mockRes();
  await dist.handleAssetStream({ method: 'HEAD' }, resHashed, `url=${encodeURIComponent(hashedUrl)}`);
  assert.equal(resHashed.statusCode, 200);
  assert.equal(resHashed.header('cache-control'), 'public, max-age=31536000, immutable');

  const unhashedUrl = 'https://gitee.com/CrimsonAishia/stronghold-protocol/releases/download/assets-v0.4.1/assets-001.zip';
  assert.equal(hasContentHashUrl(unhashedUrl), false);
  const resUnhashed = mockRes();
  await dist.handleAssetStream({ method: 'HEAD' }, resUnhashed, `url=${encodeURIComponent(unhashedUrl)}`);
  assert.equal(resUnhashed.statusCode, 200);
  assert.equal(resUnhashed.header('cache-control'), 'no-store');
  assert.equal(fetchCalls[1].cache, 'no-store');

  const resBad = mockRes();
  await dist.handleAssetStream({ method: 'GET' }, resBad, 'url=https%3A%2F%2Fevil.example%2Fa.zip');
  assert.equal(resBad.statusCode, 400);
});

async function startStreamServer(t, dist) {
  const server = http.createServer((request, response) => {
    const parsed = new URL(request.url, 'http://127.0.0.1');
    dist.handleAssetStream(request, response, parsed.search.slice(1)).catch((err) => {
      if (!response.headersSent) response.writeHead(500);
      response.destroy();
      void err;
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  const addr = server.address();
  return `http://127.0.0.1:${addr.port}`;
}

test('localhost HTTP stream handles mid-stream upstream error cleanly without uncaught errors and serves subsequent requests', async (t) => {
  let mode = 'broken';
  const uncaught = [];
  const onUncaught = (err) => uncaught.push(err);
  process.on('uncaughtException', onUncaught);
  t.after(() => process.off('uncaughtException', onUncaught));

  const dist = createAssetDistribution({
    fetch: async () => {
      if (mode === 'broken') {
        const body = new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(new TextEncoder().encode('chunk-1-'));
            setTimeout(() => ctrl.error(new Error('upstream stream exploded')), 15);
          },
        });
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'application/zip' },
        });
      }
      return new Response(new TextEncoder().encode('recovered-zip-payload'), {
        status: 200,
        headers: { 'content-type': 'application/zip', 'content-length': '21' },
      });
    },
  });

  const baseUrl = await startStreamServer(t, dist);
  const hashedUrl = `https://gitee.com/CrimsonAishia/stronghold-protocol/releases/download/assets-v0.4.1/assets-001.zip?sha256=${'a'.repeat(64)}`;
  const endpoint = `${baseUrl}/api/asset-part/stream?url=${encodeURIComponent(hashedUrl)}`;

  const firstOutcome = await new Promise((resolve) => {
    const clientReq = http.get(endpoint, (res) => {
      const chunks = [];
      let finished = false;
      const done = (kind) => {
        if (finished) return;
        finished = true;
        resolve({
          kind,
          statusCode: res.statusCode,
          complete: res.complete,
          received: Buffer.concat(chunks).toString('utf8'),
        });
      };
      res.on('data', (c) => chunks.push(c));
      res.on('error', () => done('res_error'));
      res.on('aborted', () => done('aborted'));
      res.on('end', () => done('end'));
      res.on('close', () => done('close'));
    });
    clientReq.on('error', () => resolve({ kind: 'req_error' }));
  });

  assert.equal(firstOutcome.statusCode, 200);
  assert.equal(firstOutcome.received, 'chunk-1-');
  assert.equal(firstOutcome.complete, false);

  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(uncaught, []);

  // Server remains healthy and completes subsequent downloads
  mode = 'good';
  const secondResp = await fetch(endpoint);
  assert.equal(secondResp.status, 200);
  assert.equal(secondResp.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(await secondResp.text(), 'recovered-zip-payload');
  assert.deepEqual(uncaught, []);
});

test('localhost HTTP stream aborts and cancels upstream when client disconnects mid-stream', async (t) => {
  let upstreamAborted = false;
  let upstreamCancelled = false;
  let releaseCancelWait;
  const cancelled = new Promise((resolve) => { releaseCancelWait = resolve; });

  const dist = createAssetDistribution({
    fetch: async (_url, { signal }) => {
      signal?.addEventListener('abort', () => { upstreamAborted = true; }, { once: true });
      const body = new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode('first-chunk-'));
        },
        cancel() {
          upstreamCancelled = true;
          releaseCancelWait();
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'application/zip' },
      });
    },
  });

  const baseUrl = await startStreamServer(t, dist);
  const hashedUrl = `https://gitee.com/CrimsonAishia/stronghold-protocol/releases/download/assets-v0.4.1/assets-001.zip?sha256=${'b'.repeat(64)}`;
  const endpoint = `${baseUrl}/api/asset-part/stream?url=${encodeURIComponent(hashedUrl)}`;

  await new Promise((resolve, reject) => {
    const clientReq = http.get(endpoint, (res) => {
      res.once('data', (chunk) => {
        try {
          assert.equal(chunk.toString('utf8'), 'first-chunk-');
          clientReq.destroy();
          resolve();
        } catch (err) {
          reject(err);
        }
      });
      res.on('error', () => resolve());
    });
    clientReq.on('error', () => resolve());
  });

  let cancelTimer;
  try {
    await Promise.race([
      cancelled,
      new Promise((_, reject) => {
        cancelTimer = setTimeout(() => reject(new Error('upstream cancel timed out')), 2000);
      }),
    ]);
  } finally {
    clearTimeout(cancelTimer);
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(upstreamAborted, true);
  assert.equal(upstreamCancelled, true);
});
