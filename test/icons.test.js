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
  return names.filter(n => !/^(data-tk-icon|icon)$/.test(n));
};

const defined = key => new RegExp(`(?:^|\\s)(?:'${key}'|${key}):\\s*\\[|ICONS(?:\\['${key}'\\]|\\.${key})\\s*=`, 'm').test(player);

test('every icon the README lists has a glyph in the player', () => {
  const names = documented();
  assert.ok(names.length > 60, `found ${names.length} names`);
  for (const name of names) assert.ok(defined(name), `no glyph for ${name}`);
});

test('the glyphs the native libraries name for Material icons are all drawn', () => {
  for (const key of ['headphones', 'picture-in-picture', 'flashlight', 'warning', 'camera-switch', 'fullscreen', 'volume-up', 'logout', 'play-circle', 'photo-camera']) {
    assert.ok(defined(key), key);
  }
});

test('an icon with no glyph is a neutral outlined square, not the encoder dot', () => {
  assert.match(wireframe, /\.tk-node\.tk-icon:not\(\.tk-has-icon\)\{background:transparent;border:2px solid/);
  assert.match(wireframe, /\.tk-icon:not\(\.tk-has-icon\)::before\{display:none/);
});
