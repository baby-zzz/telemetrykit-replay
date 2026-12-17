import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../public/session-logs.js';

const WF = globalThis.ReplayWireframe;

test('wireframeCss: indicators, chips, switches and buttons, per theme', () => {
  const dark = WF.wireframeCss('dark');
  const light = WF.wireframeCss('light');
  assert.notEqual(dark, light);
  for (const css of [dark, light]) {
    assert.match(css, /\.tk-checkbox\.tk-row:not\(\.tk-chip\)::before/);
    assert.match(css, /\.tk-radio\.tk-row:not\(\.tk-chip\)::after/);
    assert.match(css, /\.tk-switch:not\(\.tk-row\)\.tk-checked/);
    assert.match(css, /\.tk-btn-light\{background:#fffbb9/);
    assert.match(css, /\.tk-btn-light\.tk-disabled\{background:rgba\(255,251,185/);
    // only wireframe nodes: every selector names a .tk- class, so a web recording's DOM is never matched
    for (const rule of css.split('}').filter(Boolean)) assert.match(rule.split('{')[0], /\.tk-/);
  }
  assert.match(dark, /#d8c9fe/);
  assert.match(light, /#2e063d/);
  assert.equal(WF.wireframeCss(null), light);
});

test('fixedBox reads a wireframe node style', () => {
  assert.deepEqual(WF.fixedBox('position:fixed;left:16px;top:144px;width:379.4px;height:40px;z-index:1;'), { left: 16, top: 144, width: 379.4, height: 40 });
  assert.equal(WF.fixedBox('color:red'), null);
  assert.equal(WF.fixedBox(undefined), null);
});

test('isChipRow: narrow rows are filter chips, list rows are not', () => {
  assert.equal(WF.isChipRow({ left: 32, top: 259, width: 52.2, height: 32 }), true);
  assert.equal(WF.isChipRow({ left: 16, top: 144, width: 379.4, height: 40 }), false);
  assert.equal(WF.isChipRow(null), false);
});

test('indicatorCentre keeps a gap before the leftmost content', () => {
  assert.equal(WF.indicatorCentre({ left: 16 }, { left: 52.2 }), 14);
  assert.equal(WF.indicatorCentre({ left: 16 }, { left: 72 }), 32);
  assert.equal(WF.indicatorCentre(null, null), 14);
});

test('buttonIconStyle: leading, trailing and tight placements', () => {
  const button = { left: 16, top: 300, width: 379, height: 52 };
  const centred = WF.buttonIconStyle('camera', button, { left: 157, top: 320, width: 96, height: 20 });
  assert.match(centred.style, /left: 113px/); // label at 141, minus gap 8 and icon 20
  assert.equal(centred.textLeft, null);
  const next = WF.buttonIconStyle('chevron-right', { left: 298, top: 762, width: 77, height: 40 }, { left: 322, top: 772, width: 29, height: 20 });
  assert.match(next.style, /left: 53px/); // after the label (57), kept inside the 77px button
  const tight = WF.buttonIconStyle('bell', { left: 32, top: 380, width: 169.5, height: 40 }, { left: 44.2, top: 390, width: 145, height: 20 });
  assert.match(tight.style, /left: 10px/);
  assert.equal(tight.textLeft, 32);
  assert.equal(WF.buttonIconStyle('camera', button, null), null);
});

test('isPanel: a tall narrow card is a drawer', () => {
  assert.equal(WF.isPanel({ left: 411, top: 0, width: 320, height: 914 }), true);
  assert.equal(WF.isPanel({ left: 32, top: 203, width: 347, height: 84 }), false);
  assert.equal(WF.isPanel(null), false);
  assert.match(WF.wireframeCss('dark'), /\.tk-panel\{background:#1f0a2a/);
});
