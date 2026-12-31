// Static asset manifest (/api/assets) and safe asset serving (/static-assets/<file>) tests.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { config } from '../lib.js';
import { createApp, ReplayStore } from '../server.js';

async function withServer({ assetsDir }, fn) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'replay-assets-data-'));
  const cfg = { ...config({}), dataDir, assetsDir };
  const store = new ReplayStore(cfg);
  await store.load();
  const verifier = { async verify() { throw new Error('unused'); } };
  const log = { info() {}, warn() {}, error() {} };
  const server = http.createServer(createApp(cfg, { store, verifier, log }));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ base, cfg });
  } finally {
    await new Promise(r => server.close(r));
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

describe('static assets API and serving', () => {
  it('serves the player page scripts', async () => {
    await withServer({ assetsDir: '' }, async ({ base }) => {
      for (const file of ['player.js', 'session-logs.js']) {
        const res = await fetch(`${base}/${file}`);
        assert.equal(res.status, 200, file);
        assert.match(res.headers.get('content-type'), /^text\/javascript/);
        await res.arrayBuffer();
      }
    });
  });

  it('defaults REPLAY_ASSETS_DIR to static-assets and honors overrides', () => {
    assert.ok(config({}).assetsDir.endsWith('/static-assets/'));
    assert.equal(config({ REPLAY_ASSETS_DIR: '/tmp/custom-assets' }).assetsDir, '/tmp/custom-assets');
  });

  it('serves configured static-assets manifest and every mapped asset file', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'replay-assets-fixture-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    await fs.writeFile(path.join(dir, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    await fs.writeFile(path.join(dir, 'badge.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await fs.writeFile(
      path.join(dir, 'assets.json'),
      JSON.stringify({
        'brand-logo': { file: 'logo.svg', fit: 'contain' },
        'app-badge': { file: 'badge.png', fit: 'cover' },
        'fab-button': { icon: 'people', background: '#f5e88e', color: '#1a0422', borderRadius: '50%', border: 'none' },
        'cta-button': { background: '#15803d', color: '#ffffff', border: 'none' },
      }),
    );
    await withServer({ assetsDir: dir }, async ({ base }) => {
      const res = await fetch(`${base}/api/assets`);
      assert.equal(res.status, 200);
      const manifest = await res.json();
      assert.deepEqual(manifest['brand-logo'], { file: 'logo.svg', fit: 'contain' });
      assert.deepEqual(manifest['app-badge'], { file: 'badge.png', fit: 'cover' });
      assert.deepEqual(manifest['fab-button'], {
        icon: 'people',
        background: '#f5e88e',
        color: '#1a0422',
        borderRadius: '50%',
        border: 'none',
      });
      assert.deepEqual(manifest['cta-button'], {
        background: '#15803d',
        color: '#ffffff',
        border: 'none',
      });

      for (const entry of Object.values(manifest)) {
        if (!entry.file) continue;
        const headRes = await fetch(`${base}/static-assets/${entry.file}`, { method: 'HEAD' });
        assert.equal(headRes.status, 200, `HEAD ${entry.file} should return 200`);
        const assetRes = await fetch(`${base}/static-assets/${entry.file}`);
        assert.equal(assetRes.status, 200, `${entry.file} should return 200`);
        const expectedType = entry.file.endsWith('.svg') ? 'image/svg+xml' : 'image/png';
        assert.equal(assetRes.headers.get('content-type'), expectedType);
        assert.equal(assetRes.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(assetRes.headers.get('cache-control'), 'no-cache');
        const etag = assetRes.headers.get('etag');
        assert.match(etag, /^"[A-Za-z0-9_-]{22}"$/);
        const again = await fetch(`${base}/static-assets/${entry.file}`, { headers: { 'If-None-Match': etag } });
        assert.equal(again.status, 304);
        assert.match(assetRes.headers.get('content-security-policy'), /frame-ancestors 'self'/);
        assert.match(assetRes.headers.get('content-security-policy'), /default-src 'none'/);
        assert.ok((await assetRes.arrayBuffer()).byteLength > 0);
      }
    });
  });

  it('returns {} when assets.json is missing and filters unsafe manifest entries', async t => {
    const assetsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'replay-assets-'));
    t.after(() => fs.rm(assetsDir, { recursive: true, force: true }));

    await withServer({ assetsDir }, async ({ base }) => {
      const missingRes = await fetch(`${base}/api/assets`);
      assert.equal(missingRes.status, 200);
      assert.deepEqual(await missingRes.json(), {});

      await fs.writeFile(
        path.join(assetsDir, 'assets.json'),
        JSON.stringify({
          'valid-webp': { file: 'badge.webp', fit: 'cover' },
          'valid-default-fit': { file: 'logo.png', fit: 'invalid-fit' },
          'valid-icon-style': {
            icon: 'chevron-right',
            background: 'rgba(21, 128, 61, 0.9)',
            color: 'currentColor',
            border: '1.5px solid #cbd5e1',
            borderRadius: '12px 12px 0 0',
          },
          'valid-themed': { icon: 'add', background: '#fffbb9', light: { background: '#2e063d', color: '#ffffff' }, dark: { icon: 'close' } },
          'bad-themed-file': { icon: 'add', light: { file: 'logo.svg' } },
          'bad-themed-style': { icon: 'add', dark: { background: 'url(https://evil.example/a.png)' } },
          'bad-themed-nested': { icon: 'add', light: { dark: { color: '#fff' } } },
          'bad-icon-chars': { icon: 'back;evil' },
          'bad-icon-len': { icon: 'a'.repeat(33) },
          'valid-motion': { icon: 'chevron-down', motion: 'bounce' },
          'bad-motion': { icon: 'add', motion: 'x 1s; color: red' },
          'bad-themed-motion': { icon: 'add', dark: { motion: 'bounce' } },
          'bad-bg-semicolon': { icon: 'back', background: '#fff; color: red' },
          'bad-bg-url': { background: 'url(https://evil.example/a.png)' },
          'bad-color-expr': { color: 'expression(alert(1))' },
          'bad-border-inj': { border: '1px solid #fff; outline: none' },
          'bad-radius-inj': { borderRadius: '50%; position: fixed' },
          traversal: { file: '../secret.png', fit: 'contain' },
          subdir: { file: 'nested/logo.svg', fit: 'contain' },
          badext: { file: 'payload.js', fit: 'contain' },
          hidden: { file: '.secret.png', fit: 'contain' },
          doubledot: { file: 'a..b.png', fit: 'contain' },
          ['bad/key']: { file: 'logo.png', fit: 'contain' },
        }),
      );
      const filteredRes = await fetch(`${base}/api/assets`);
      assert.equal(filteredRes.status, 200);
      assert.deepEqual(await filteredRes.json(), {
        'valid-webp': { file: 'badge.webp', fit: 'cover' },
        'valid-default-fit': { file: 'logo.png', fit: 'contain' },
        'valid-icon-style': {
          icon: 'chevron-right',
          background: 'rgba(21, 128, 61, 0.9)',
          color: 'currentColor',
          border: '1.5px solid #cbd5e1',
          borderRadius: '12px 12px 0 0',
        },
        'valid-themed': { icon: 'add', background: '#fffbb9', light: { background: '#2e063d', color: '#ffffff' }, dark: { icon: 'close' } },
        'valid-motion': { icon: 'chevron-down', motion: 'bounce' },
      });
    });
  });

  it('serves webp and rejects path traversal, disallowed extensions, hidden files, and symlinks', async t => {
    const assetsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'replay-assets-sec-'));
    const outsideFile = path.join(os.tmpdir(), `replay-outside-${process.pid}.png`);
    t.after(async () => {
      await fs.rm(assetsDir, { recursive: true, force: true });
      await fs.rm(outsideFile, { force: true });
    });

    await fs.writeFile(path.join(assetsDir, 'sample.webp'), Buffer.from('RIFFWEBP'));
    await fs.writeFile(path.join(assetsDir, 'assets.json'), '{}');
    await fs.writeFile(path.join(assetsDir, '.hidden.png'), Buffer.from('PNG'));
    await fs.mkdir(path.join(assetsDir, 'sub'));
    await fs.writeFile(path.join(assetsDir, 'sub', 'nested.svg'), '<svg/>');
    await fs.writeFile(outsideFile, Buffer.from('SECRET'));
    await fs.symlink(outsideFile, path.join(assetsDir, 'link.png'));

    await withServer({ assetsDir }, async ({ base }) => {
      const ok = await fetch(`${base}/static-assets/sample.webp`);
      assert.equal(ok.status, 200);
      assert.equal(ok.headers.get('content-type'), 'image/webp');

      const rejected = [
        '/static-assets/../server.js',
        '/static-assets/%2e%2e/server.js',
        '/static-assets/..%2fserver.js',
        '/static-assets/sub/nested.svg',
        '/static-assets/sub%2fnested.svg',
        '/static-assets/assets.json',
        '/static-assets/.hidden.png',
        '/static-assets/a..b.png',
        '/static-assets/%ZZ',
        '/static-assets/link.png',
        '/static-assets/does-not-exist.png',
      ];
      for (const p of rejected) {
        const res = await fetch(`${base}${p}`);
        assert.equal(res.status, 404, `${p} must be rejected with 404`);
      }
    });
  });

  it('accepts an https CDN url instead of a file and refuses unsafe ones', async t => {
    const assetsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'replay-assets-url-'));
    t.after(() => fs.rm(assetsDir, { recursive: true, force: true }));
    await fs.writeFile(
      path.join(assetsDir, 'assets.json'),
      JSON.stringify({
        'cdn-font': { url: 'https://cdn.example.com/fonts/Icons.{ext}' },
        'cdn-image': { url: 'https://cdn.example.com/img/a.png', fit: 'cover' },
        'http-url': { url: 'http://cdn.example.com/a.png' },
        'quote-url': { url: "https://cdn.example.com/a.png');x:url('" },
        'space-url': { url: 'https://cdn.example.com/a b.png' },
        'paren-url': { url: 'https://cdn.example.com/a(1).png' },
        'file-and-url': { file: 'logo.svg', url: 'https://cdn.example.com/a.png' },
        'themed-url': { light: { url: 'https://cdn.example.com/a.png' } },
        'by-class': { file: 'logo.svg', classes: ['user-icon', 'user-icon', 'panel_avatar'] },
        'bad-class': { file: 'logo.svg', classes: ['a b'] },
        'css-class': { file: 'logo.svg', classes: ['x{}'] },
        'empty-classes': { file: 'logo.svg', classes: [] },
        'themed-classes': { dark: { classes: ['user-icon'] } },
      }),
    );
    await withServer({ assetsDir }, async ({ base }) => {
      const manifest = await (await fetch(`${base}/api/assets`)).json();
      assert.deepEqual(manifest, {
        'cdn-font': { url: 'https://cdn.example.com/fonts/Icons.{ext}' },
        'cdn-image': { url: 'https://cdn.example.com/img/a.png', fit: 'cover' },
        'by-class': { file: 'logo.svg', fit: 'contain', classes: ['user-icon', 'panel_avatar'] },
      });
      // the standalone page admits the origins the entries name for images and fonts, nothing else does
      const csp = (await fetch(`${base}/`)).headers.get('content-security-policy');
      assert.match(csp, /font-src 'self' data: https:\/\/cdn\.example\.com;/);
      assert.match(csp, /img-src 'self' data: blob: https:\/\/cdn\.example\.com;/);
      assert.doesNotMatch((await fetch(`${base}/player.js`)).headers.get('content-security-policy') || '', /cdn\.example\.com/);
    });
  });
});
