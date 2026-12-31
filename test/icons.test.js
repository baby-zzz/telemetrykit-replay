import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const player = readFileSync(new URL('../public/player.js', import.meta.url), 'utf8');
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const wireframe = readFileSync(new URL('../public/session-logs.js', import.meta.url), 'utf8');

const documented = () => {
  const line = readme.split('\n').find(l => l.startsWith('Built-in icon names'));
  assert.ok(line, 'the README lists the built-in icon names');
  const names = [...line.split('. ')[0].matchAll(/`([a-z0-9-]+)`/g)].map(m => m[1]);
  return names.filter(n => !/^(data-tk-icon|icon|signal-\d)$/.test(n));
};

const defined = key => new RegExp(`(?:^|\\s)(?:'${key}'|${key}):\\s*\\[|ICONS(?:\\['${key}'\\]|\\.${key})\\s*=`, 'm').test(player);

test('every icon the README lists has a glyph in the player', () => {
  const names = documented();
  assert.ok(names.length > 60, `found ${names.length} names`);
  for (const name of names) assert.ok(defined(name), `no glyph for ${name}`);
});

test('the glyphs the native libraries name for Material icons are all drawn', () => {
  for (const key of ['headphones', 'picture-in-picture', 'flashlight', 'warning', 'camera-switch', 'fullscreen', 'volume-up', 'volume-down', 'lock-open', 'chevron-left', 'bell-filled', 'moon-filled', 'settings-filled', 'logout', 'play-circle', 'photo-camera']) {
    assert.ok(defined(key), key);
  }
});

test('an icon with no glyph is a soft disc without an outline, which would read as a checkbox', () => {
  const rule = /\.tk-node\.tk-icon:not\(\.tk-has-icon\)\{([^`]*)\}`/.exec(wireframe)?.[1];
  assert.ok(rule, 'the rule for an icon without a glyph');
  assert.match(rule, /border:none/);
  assert.match(rule, /border-radius:999px/);
  assert.doesNotMatch(rule, /solid/);
  assert.match(wireframe, /\.tk-icon:not\(\.tk-has-icon\)::before\{display:none/);
});

test('an icon with a glyph has no disc behind it, unless the recording gives it a background', () => {
  // not !important: the inline background of an icon that has one of its own wins
  assert.ok(wireframe.includes('.tk-node.tk-icon.tk-has-icon{background:transparent}'));
});

test('the connection quality has a glyph for none to four bars', () => {
  assert.match(player, /for \(let bars = 0; bars <= 4; bars\+\+\)[\s\S]{0,400}ICONS\[`signal-\$\{bars\}`\]/);
});

test('the control bar sets its own colours, not the light text of a dark page on its white background', () => {
  const css = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const rule = /\.rr-controller \{([^}]*)\}/.exec(css)?.[1] || '';
  assert.match(rule, /background: var\(--panel\) !important/);
  assert.match(rule, /color: var\(--text\)/);
});

test("the player adds its rules to a stylesheet the recording carries as _cssText (TelemetryKit for Swift)", () => {
  assert.match(player, /a\._cssText \+= `\/\*tk-fidelity\*\/\$\{window\.ReplayWireframe\.APPLE_CSS\}`/);
});

test('an icon in a button with a text of its own stands before it, a symbol has the size it records, underscores in a name are hyphens', () => {
  assert.match(player, /beforeText \? \[svg, \.\.\.node\.childNodes\]/);
  assert.match(player, /symbolSize > 0\s*\? `width: \$\{symbolSize\}px; height: \$\{symbolSize\}px;/);
  assert.match(player, /\['data-tk-icon'\]\.replaceAll\('_', '-'\)/);
});
