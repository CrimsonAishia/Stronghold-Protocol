import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layoutScene } from '../../public/js/ui/shop/layoutAdapter.js';
import { buildRecords } from '../../public/js/render/shop/cardWebgl.js';

const rect = (w, h, stretch = false, pivot = [0.5, 0.5]) => ({
  anchors: { min: [0, 0], max: stretch ? [1, 1] : [0, 0] },
  pivot, sizeDelta: [w, h], anchoredPosition: [0, 0],
});
const group = (axis, control = [false, false]) => ({ axis, control, expand: [false, false], spacing: 4, align: 0 });
const cards = (count) => Array.from({ length: count }, (_, i) => ({
  name: `card_${i}`, rect: rect(157, 207, false, [0.2, 0.75]), children: [],
}));

function fixture(count = 4, fitted = false) {
  const row = {
    name: 'group_slots', rect: rect(640, 207, true, [0.3, 0.8]),
    layout: group('h'), children: cards(count),
  };
  const panel = {
    name: 'panel_shop_main', rect: rect(1920, 372),
    layout: { ...group('h', fitted ? [true, true] : [false, false]), align: 2 },
    children: [row],
  };
  return { panel, row };
}

function geometry(panel) {
  const out = [];
  function walk(box, x = 0, y = 0) {
    const left = x + box.left, top = y + box.top;
    out.push({ name: box.node.name, x: left, y: top, w: box.w, h: box.h });
    for (const child of box.children) walk(child, left, top);
  }
  walk(layoutScene(panel).panelBox);
  for (const box of out) {
    assert.ok([box.x, box.y, box.w, box.h].every(Number.isFinite), box.name);
    assert.ok(box.w >= 0 && box.h >= 0, `${box.name}: negative size ${box.w} x ${box.h}`);
  }
  // RectTransform round-trips can introduce sub-pixel floating-point noise.
  return out.map((box) => Object.fromEntries(Object.entries(box).map(([k, v]) => [k, typeof v === 'number' ? Math.round(v * 1e8) / 1e8 : v])));
}

test('freeze/unfreeze and same-size refresh keep reused card-row geometry stable', () => {
  const { panel, row } = fixture();
  const first = geometry(panel);
  const pivot = [...row.rect.pivot];
  for (let i = 0; i < 20; i++) {
    if (i % 3 === 0) row.children = cards(4); // A refreshed row reuses its panel holder.
    for (const card of row.children) card.frozen = i % 2 === 0;
    assert.deepEqual(geometry(panel), first, `private-state update ${i + 1}`);
    assert.deepEqual(row.rect.pivot, pivot);
  }
});

test('new and removed slots reflow to the same layout as a fresh fitted shop', () => {
  const { panel, row } = fixture(4, true);
  geometry(panel);
  for (const count of [6, 3, 5, 4, 0, 6]) {
    row.children = cards(count);
    const expected = geometry(fixture(count, true).panel);
    assert.deepEqual(geometry(panel), expected, `${count} slots`);
    assert.deepEqual(geometry(panel), expected, `${count} slots, repeated update`);
  }
});

test('render records keep the same card rectangles after layout write-back and repeated updates', () => {
  const { panel, row } = fixture();
  const snapshot = () => {
    layoutScene(panel);
    const built = buildRecords({ root: panel }, null, { size: [1920, 372] });
    return row.children.map((card) => {
      const box = built.boxes.get(card.name);
      assert.ok(box && box.w > 0 && box.h > 0);
      return [box.x, box.y, box.w, box.h].map((n) => Math.round(n * 1e8) / 1e8);
    });
  };
  const first = snapshot();
  for (let i = 0; i < 10; i++) assert.deepEqual(snapshot(), first);
});

test('vertical layout groups preserve the first placement on both uncontrolled axes', () => {
  const { panel } = fixture();
  panel.layout = group('v');
  const first = geometry(panel);
  for (let i = 0; i < 10; i++) assert.deepEqual(geometry(panel), first);
});

test('root, ordinary descendants and ignored children retain their authored anchors and pivots', () => {
  const { panel, row } = fixture();
  const ignored = { name: 'ignored_fx', element: { ignore: true }, rect: rect(10, 20, true, [0.1, 0.9]), children: [] };
  const free = { name: 'portrait', rect: rect(20, 30, true, [0.4, 0.6]), children: [] };
  row.children[0].children.push(free);
  panel.children.push(ignored);
  const keep = [panel, ignored, free].map((node) => ({ node, anchors: structuredClone(node.rect.anchors), pivot: [...node.rect.pivot] }));
  const first = geometry(panel);
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(geometry(panel), first);
    for (const { node, anchors, pivot } of keep) {
      assert.deepEqual(node.rect.anchors, anchors, node.name);
      assert.deepEqual(node.rect.pivot, pivot, node.name);
    }
  }
});
