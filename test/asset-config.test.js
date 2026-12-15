import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../public/asset-config.js';

const AC = globalThis.AssetConfig;
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
const svgUri = `data:image/svg+xml;base64,${svg.toString('base64')}`;
const pngUri = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64')}`;

test('dataUriSize: type must match the extension, base64 only, size limit', () => {
  assert.equal(AC.dataUriSize('logo.svg', svgUri), svg.length);
  assert.equal(AC.dataUriSize('badge.png', pngUri), 4);
  assert.equal(AC.dataUriSize('logo.png', svgUri), null);
  assert.equal(AC.dataUriSize('logo.svg', 'data:image/svg+xml,<svg/>'), null);
  assert.equal(AC.dataUriSize('logo.svg', 'data:image/svg+xml;base64,abc'), null);
  assert.equal(AC.dataUriSize('logo.svg', 'data:image/svg+xml;base64,ab!d'), null);
  assert.equal(AC.dataUriSize('../logo.svg', svgUri), null);
  assert.equal(AC.dataUriSize('.logo.svg', svgUri), null);
  assert.equal(AC.dataUriSize('logo.js', 'data:text/javascript;base64,YWxlcnQoMSk='), null);
  assert.equal(AC.dataUriSize('logo.svg', 42), null);
  const big = `data:image/png;base64,${Buffer.alloc(AC.MAX_FILE_BYTES + 3).toString('base64')}`;
  assert.equal(AC.dataUriSize('big.png', big), null);
});

test('pluginFiles: keeps valid files only, within count and total size', () => {
  assert.deepEqual(AC.pluginFiles(null), {});
  assert.deepEqual(AC.pluginFiles({ files: [] }), {});
  assert.deepEqual(AC.pluginFiles({ files: { 'logo.svg': svgUri, 'bad.png': svgUri, 'x/y.svg': svgUri } }), { 'logo.svg': svgUri });
  const chunk = `data:image/png;base64,${Buffer.alloc(AC.MAX_FILE_BYTES - 1).toString('base64')}`;
  const many = {};
  for (let i = 0; i < 12; i += 1) many[`f${String(i).padStart(2, '0')}.png`] = chunk;
  const kept = AC.pluginFiles({ files: many });
  assert.equal(Object.keys(kept).length, Math.floor(AC.MAX_TOTAL_BYTES / (AC.MAX_FILE_BYTES - 1)));
});

test('mergeAssets: plugin entries replace server entries of the same key; bad keys and values dropped', () => {
  const server = { 'brand-logo': { file: 'logo.svg', fit: 'contain' }, 'cta-button': { background: '#000' }, ['bad/key']: { icon: 'add' } };
  const merged = AC.mergeAssets(server, {
    assets: { 'cta-button': { background: '#15803d', light: { color: '#fff' } }, 'new-icon': { icon: 'add' }, __proto__: { icon: 'x' }, list: [1], ['a b']: { icon: 'add' } },
  });
  assert.deepEqual(merged, {
    'brand-logo': { file: 'logo.svg', fit: 'contain' },
    'cta-button': { background: '#15803d', light: { color: '#fff' } },
    'new-icon': { icon: 'add' },
  });
  assert.deepEqual(AC.mergeAssets(null, null), {});
  assert.deepEqual(AC.mergeAssets(server, { assets: 'nope' }), { 'brand-logo': server['brand-logo'], 'cta-button': server['cta-button'] });
});

test('fileUrl: the plugin copy first, else the replay server; never an unsafe name', () => {
  assert.equal(AC.fileUrl('logo.svg', { 'logo.svg': 'blob:x/1' }), 'blob:x/1');
  assert.equal(AC.fileUrl('logo.svg', {}), '/replay/static-assets/logo.svg');
  assert.equal(AC.fileUrl("a').svg", {}), null);
  assert.equal(AC.fileUrl('../x.svg', {}), null);
});

test('objectUrls: object URLs of the decoded bytes, data URI when that fails', () => {
  const made = [];
  const URLStub = { createObjectURL: blob => (made.push(blob), `blob:test/${made.length}`) };
  const urls = AC.objectUrls({ 'logo.svg': svgUri }, { atob: s => Buffer.from(s, 'base64').toString('latin1'), Blob, URL: URLStub });
  assert.deepEqual(urls, { 'logo.svg': 'blob:test/1' });
  assert.equal(made[0].type, 'image/svg+xml');
  assert.equal(made[0].size, svg.length);
  const failing = AC.objectUrls({ 'logo.svg': svgUri }, { atob: () => { throw new Error('no'); }, Blob, URL: URLStub });
  assert.deepEqual(failing, { 'logo.svg': svgUri });
});
