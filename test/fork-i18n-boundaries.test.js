import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkTranslation, setMessages, setLang, t, registerLangs } from '../shared/i18n.js';
import { PRODUCT_UI_LANGS, composeProductUiMessages, productUiPath } from '../shared/product/i18n.js';
import { loadProductUiMessages } from '../public/js/product/i18n.js';
import { readProductUiMessages, writeProductUiTemplate } from '../tools/product-i18n.mjs';
import { checkPack, packTemplate } from '../tools/i18n.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('product supplements retain upstream metadata and every shipped translation is valid', () => {
  for (const lang of PRODUCT_UI_LANGS) {
    const base = JSON.parse(readFileSync(path.join(ROOT, 'public/i18n', `${lang}.json`), 'utf8'));
    const extra = JSON.parse(readFileSync(path.join(ROOT, 'public/i18n/product', `${lang}.json`), 'utf8'));
    const merged = readProductUiMessages(ROOT, lang, base);
    assert.deepEqual(merged._meta, base._meta);
    assert.ok(Object.keys(extra).length > 100, lang);
    for (const [key, value] of Object.entries(extra)) {
      assert.ok(!key.startsWith('_'), `${lang}: product dictionaries contain only strings`);
      assert.equal(typeof value, 'string', `${lang}: ${key}`);
      assert.ok(value.trim(), `${lang}: ${key}`);
      const msgid = key.includes('::') ? key.slice(key.indexOf('::') + 2) : key;
      assert.equal(checkTranslation(msgid, value).ok, true, `${lang}: ${key}`);
      assert.equal(merged[key], value);
    }
  }
});

test('product and installed overlays compose without replacing upstream metadata or unrelated strings', async (ctx) => {
  const calls = [];
  const extra = await loadProductUiMessages('en', async (url, options) => {
    calls.push([url, options]);
    return { ok: true, json: async () => ({ _meta: { name: 'wrong' }, 开始: 'Product start', '房间 {n}': 'Room {n}', '错误 {n}': 'Broken {other}' }) };
  });
  assert.deepEqual(calls, [['/i18n/product/en.json', { cache: 'no-cache' }]]);
  const base = { _meta: { name: 'English' }, 开始: 'Start', 结束: 'End' };
  assert.deepEqual(composeProductUiMessages(base, extra), { _meta: base._meta, 开始: 'Product start', 结束: 'End', '房间 {n}': 'Room {n}' });
  assert.deepEqual(base, { _meta: { name: 'English' }, 开始: 'Start', 结束: 'End' });
  ctx.after(() => { setMessages('en', {}); setLang('zh'); });
  registerLangs([{ code: 'en', fallback: [], base: null, data: false }]);
  setMessages('en', composeProductUiMessages(base, extra));
  const { addMessages } = await import('../shared/i18n.js');
  addMessages('en', { 开始: 'Installed start' });
  setLang('en');
  assert.equal(t('开始'), 'Installed start');
  assert.equal(t('结束'), 'End');
});

test('unavailable product supplement retains upstream language; unsupported languages make no request', async (ctx) => {
  const warnings = [];
  ctx.mock.method(console, 'warn', (message) => warnings.push(message));
  assert.deepEqual(await loadProductUiMessages('en', async () => ({ ok: false })), {});
  assert.equal(warnings.length, 1);
  let calls = 0;
  for (const lang of ['zh', 'fr', '../en']) {
    assert.equal(productUiPath(lang), null);
    assert.deepEqual(await loadProductUiMessages(lang, async () => { calls++; }), {});
  }
  assert.equal(calls, 0);
});

test('strict checker sees malformed product translations rather than silently discarding them', (ctx) => {
  const root = mkdtempSync(path.join(tmpdir(), 'sp-product-i18n-'));
  ctx.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'public/i18n/product'), { recursive: true });
  const base = { _meta: { complete: true }, '房间 {n}': 'Room {n}' };
  assert.deepEqual(readProductUiMessages(root, 'en', base), base, 'a checkout without product supplements stays upstream');
  writeFileSync(path.join(root, 'public/i18n/product/en.json'), JSON.stringify({ '房间 {n}': 'Room {bad}' }));
  const result = checkPack(readProductUiMessages(root, 'en', base), new Map([['房间 {n}', { where: 'test', params: new Set(['n']) }]]), new Set(['房间 {n}']));
  assert.equal(result.errors.length, 1);
  assert.equal(result.translated, 0);
});

test('template updates keep upstream files untouched and add missing product keys to the supplement', (ctx) => {
  const root = mkdtempSync(path.join(tmpdir(), 'sp-product-template-'));
  ctx.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'public/i18n/product'), { recursive: true });
  const baseFile = path.join(root, 'public/i18n/en.json');
  const productFile = path.join(root, 'public/i18n/product/en.json');
  const base = JSON.stringify({ _meta: { complete: true }, 开始: 'Start' });
  writeFileSync(baseFile, base);
  writeFileSync(productFile, JSON.stringify({ 雷达: 'Radar' }));
  const result = writeProductUiTemplate(root, 'en', { msgids: ['开始', '雷达', '好友'], fill: { 好友: 'Friends' }, template: packTemplate });
  assert.equal(result.where, 'public/i18n/product/en.json');
  assert.equal(readFileSync(baseFile, 'utf8'), base);
  assert.deepEqual(JSON.parse(readFileSync(productFile, 'utf8')), { 雷达: 'Radar', 好友: 'Friends' });
  assert.equal(writeProductUiTemplate(root, 'qaa', { msgids: [], template: packTemplate }), null);
});
