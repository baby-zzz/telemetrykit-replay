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

test('parseColor, luminance and inlineProp', () => {
  assert.deepEqual(WF.parseColor('#2e063d'), { r: 46, g: 6, b: 61, a: 1 });
  assert.deepEqual(WF.parseColor('rgba(0,0,0,0.65)'), { r: 0, g: 0, b: 0, a: 0.65 });
  assert.equal(WF.parseColor('red'), null);
  assert.ok(WF.luminance(WF.parseColor('#ffffff')) > 0.99);
  assert.equal(WF.inlineProp('left:0px;background-color:#fff;color:#111 !important', 'background'), '#fff');
  assert.equal(WF.inlineProp('background:#2e063d;color:#fff', 'color'), '#fff');
  assert.equal(WF.inlineProp('background:#2e063d', 'color'), null);
  assert.equal(WF.inlineProp(undefined, 'color'), null);
});

test('iconColor: the recorded colour, else contrast with the button background', () => {
  assert.equal(WF.iconColor('background:#2e063d;color:#f0f0f0'), '#f0f0f0');
  assert.equal(WF.iconColor('width:56px;background:#2e063d;'), '#ffffff');
  assert.equal(WF.iconColor('width:56px;background:#fffbb9;'), '#1a0422');
  assert.equal(WF.iconColor('width:56px;background:rgba(0,0,0,0.1);'), null);
  assert.equal(WF.iconColor('width:56px;'), null);
});

test('isFullScreen: a dismiss target covers the screen, a FAB does not', () => {
  assert.equal(WF.isFullScreen({ left: 0, top: 0, width: 411.4, height: 914.3 }), true);
  assert.equal(WF.isFullScreen({ left: 339, top: 738, width: 56, height: 56 }), false);
  assert.equal(WF.isFullScreen(null), false);
  const css = WF.wireframeCss('light');
  assert.match(css, /\.tk-button\.tk-scrim\{background:transparent/);
  assert.match(css, /\.tk-button\.tk-text-btn\{background:transparent/);
});

test('headerBand: an app bar the recording does not carry', () => {
  const kids = [
    { kind: 'scroll', box: { left: 0, top: 88, width: 411, height: 722 }, color: null },
    { kind: 'text', box: { left: 16, top: 42, width: 76, height: 28 }, color: '#ffffff' },
  ];
  assert.deepEqual(WF.headerBand('#fdf8ff', '#2e063d', kids), { height: 88, color: '#2e063d' });
  // dark page, light ancestor, a dark title or no scroll area: nothing to draw
  assert.equal(WF.headerBand('#1a0422', '#2e063d', kids), null);
  assert.equal(WF.headerBand('#fdf8ff', '#f0f0f0', kids), null);
  assert.equal(WF.headerBand('#fdf8ff', '#2e063d', [kids[0], { ...kids[1], color: '#1a0422' }]), null);
  assert.equal(WF.headerBand('#fdf8ff', '#2e063d', [kids[1]]), null);
  assert.equal(WF.headerBand('rgba(0,0,0,.5)', '#2e063d', kids), null);
});

test('isTextButton: a button with no captured background and no filled style', () => {
  assert.equal(WF.isTextButton({ classes: ['tk-node', 'tk-button', 'tk-btn-light'], style: 'left:1px;' }), true);
  assert.equal(WF.isTextButton({ classes: ['tk-node', 'tk-button'], style: 'left:1px;' }), true);
  assert.equal(WF.isTextButton({ classes: ['tk-node', 'tk-button'], style: 'background:#2e063d;' }), false);
  assert.equal(WF.isTextButton({ classes: ['tk-node', 'tk-button', 'tk-btn-primary'], style: '' }), false);
  assert.equal(WF.isTextButton({ classes: ['tk-node', 'tk-button'], style: '', hasIcon: true }), false);
  assert.equal(WF.isTextButton({ classes: ['tk-node', 'tk-row'], style: '' }), false);
});

test('isMultiline: a text box two lines high for its font wraps, one line does not', () => {
  assert.equal(WF.isMultiline('left:9px;top:10px;width:121px;height:39.6px;font-size:16px;'), true);
  assert.equal(WF.isMultiline('left:9px;top:10px;width:121px;height:19.5px;font-size:16px;'), false);
  // no font size recorded, or no box
  assert.equal(WF.isMultiline('left:9px;top:10px;width:121px;height:39.6px;'), false);
  assert.equal(WF.isMultiline('font-size:16px;'), false);
  assert.equal(WF.isMultiline(undefined), false);
});

test('APPLE_CSS: no outline around a button with a background of its own, no disc behind a drawn icon, no Material rules', () => {
  assert.ok(WF.APPLE_CSS.includes('.tk-button:not([style*="border:"]){border:none;}'));
  assert.ok(WF.APPLE_CSS.includes('.tk-button:not([style*="background:"]){background:rgba(148,163,184,.18);}'));
  assert.ok(WF.APPLE_CSS.includes('.tk-icon::before{display:none;}'));
  assert.ok(WF.APPLE_CSS.includes('.tk-icon.tk-has-icon{background:transparent;}'));
  assert.doesNotMatch(WF.APPLE_CSS, /tk-switch|tk-row/);
});

test('applyMotions: a hop starts when the element appears, goes on across snapshots and rests at the lowest place', () => {
  const at = (timestamp, top, extra = []) => ({
    type: 2,
    timestamp,
    data: { node: { type: 2, attributes: {}, childNodes: [{ type: 3, isStyle: true, textContent: '.tk-node{}' }, ...(top === null ? [] : [{ type: 2, attributes: { 'data-tk-id': 'hint', style: `position:fixed;left:1px;top:${top}px;` }, childNodes: [] }]), ...extra] } },
  });
  const other = { type: 2, attributes: { 'data-tk-id': 'still', style: 'top:5px;' }, childNodes: [] };
  const events = [at(1000, 211, [other]), at(1400, 201), at(3000, null), at(9000, 211), { type: 3, timestamp: 9100, data: {} }];
  WF.applyMotions(events, a => (a['data-tk-id'] === 'hint' ? 'bounce' : null));
  const style = i => events[i].data.node.childNodes[1].attributes.style;
  assert.equal(style(0), 'position:fixed;left:1px;top:211px;;animation: tk-bounce 1680ms 0ms both;');
  assert.equal(style(1), 'position:fixed;left:1px;top:211px;;animation: tk-bounce 1680ms -400ms both;');
  assert.equal(style(3), 'position:fixed;left:1px;top:211px;;animation: tk-bounce 1680ms 0ms both;', 'it was gone: a new hop');
  assert.equal(other.attributes.style, 'top:5px;');
  assert.match(events[0].data.node.childNodes[0].textContent, /@keyframes tk-bounce\{/);
  assert.equal(events[2].data.node.childNodes[0].textContent, '.tk-node{}');
});

test('applyMotions: an unknown movement and an element without a place are left alone', () => {
  const node = { type: 2, attributes: { 'data-tk-id': 'a', style: 'top:5px;' }, childNodes: [{ type: 2, attributes: { 'data-tk-id': 'b', style: 'left:1px;' }, childNodes: [] }] };
  WF.applyMotions([{ type: 2, timestamp: 1, data: { node } }], a => (a['data-tk-id'] === 'a' ? 'constructor' : 'bounce'));
  assert.equal(node.attributes.style, 'top:5px;');
  assert.equal(node.childNodes[0].attributes.style, 'left:1px;');
});
