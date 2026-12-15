// Through the Grafana app plugin's proxy routes: the shared secret (REPLAY_GRAFANA_SECRET) and brand assets managed
// from Grafana (dataDir/assets over REPLAY_ASSETS_DIR).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { config } from '../lib.js';
import { createApp, ReplayStore } from '../server.js';

const SECRET = 'grafana-shared-secret-for-tests';
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);

async function withServer(over, fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'replay-grafana-'));
  const assetsDir = path.join(root, 'defaults');
  await fs.mkdir(assetsDir);
  await fs.writeFile(path.join(assetsDir, 'logo.svg'), SVG);
  await fs.writeFile(path.join(assetsDir, 'assets.json'), JSON.stringify({ 'brand-logo': { file: 'logo.svg' }, 'cta-button': { background: '#000000' } }));
  const cfg = { ...config({}), dataDir: path.join(root, 'data'), assetsDir, grafanaSecret: SECRET, maxAssetFiles: 3, maxAssetBytes: 4096, maxAssetFileBytes: 2048, ...over };
  const store = new ReplayStore(cfg);
  await store.load();
  const log = { info() {}, warn() {}, error() {} };
  const server = http.createServer(createApp(cfg, { store, verifier: { async verify() { throw new Error('unused'); } }, log }));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ base, cfg, root });
  } finally {
    await new Promise(r => server.close(r));
    await fs.rm(root, { recursive: true, force: true });
  }
}

const viewer = { 'X-Replay-Grafana-Secret': SECRET, 'X-Replay-Grafana-Role': 'Viewer' };
const admin = { 'X-Replay-Grafana-Secret': SECRET, 'X-Replay-Grafana-Role': 'Admin' };

describe('Grafana proxy routes', () => {
  it('with REPLAY_GRAFANA_SECRET the player API needs the secret; /healthz and ingest do not', async () => {
    await withServer({}, async ({ base }) => {
      assert.equal((await fetch(`${base}/api/sessions`)).status, 401);
      assert.equal((await fetch(`${base}/`)).status, 401);
      assert.equal((await fetch(`${base}/api/sessions`, { headers: { 'X-Replay-Grafana-Secret': 'wrong' } })).status, 401);
      assert.equal((await fetch(`${base}/api/sessions`, { headers: viewer })).status, 200);
      assert.equal((await fetch(`${base}/`, { headers: viewer })).status, 200);
      assert.deepEqual(await (await fetch(`${base}/api/connection`, { headers: viewer })).json(), { grafanaSecret: 'verified', manageAssets: true });
      assert.equal((await fetch(`${base}/healthz`)).status, 200);
      assert.equal((await fetch(`${base}/ingest/session`, { method: 'POST', body: '{}' })).status, 401);
    });
  });

  it('without the secret the player API trusts the reverse proxy and assets cannot be managed', async () => {
    await withServer({ grafanaSecret: '' }, async ({ base }) => {
      assert.equal((await fetch(`${base}/api/sessions`)).status, 200);
      assert.deepEqual(await (await fetch(`${base}/api/connection`)).json(), { grafanaSecret: 'off', manageAssets: false });
      assert.equal((await fetch(`${base}/manage/assets`, { headers: admin })).status, 404);
    });
  });

  it('keep through the proxy needs no Origin check (Grafana checks CSRF); the secret is still required', async () => {
    await withServer({}, async ({ base }) => {
      const res = await fetch(`${base}/api/sessions/abcdef123/keep`, { method: 'DELETE', headers: viewer });
      assert.equal(res.status, 404); // no such session, but past the origin check
      assert.equal((await fetch(`${base}/api/sessions/abcdef123/keep`, { method: 'DELETE' })).status, 401);
    });
  });

  it('managing assets needs the secret and the Admin role of the admin route', async () => {
    await withServer({}, async ({ base }) => {
      assert.equal((await fetch(`${base}/manage/assets`)).status, 401);
      assert.equal((await fetch(`${base}/manage/assets`, { headers: { 'X-Replay-Grafana-Secret': 'nope', 'X-Replay-Grafana-Role': 'Admin' } })).status, 401);
      assert.equal((await fetch(`${base}/manage/assets`, { headers: viewer })).status, 403);
      const res = await fetch(`${base}/manage/assets`, { headers: admin });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.deepEqual(body.defaults, { 'brand-logo': { file: 'logo.svg', fit: 'contain' }, 'cta-button': { background: '#000000' } });
      assert.deepEqual(body.overrides, {});
      assert.deepEqual(body.files, [{ name: 'logo.svg', size: SVG.length, source: 'server' }]);
      assert.deepEqual(body.limits, { maxFileBytes: 2048, maxFiles: 3, maxBytes: 4096 });
    });
  });

  it('files: upload replaces the default of the same name, type checked, limits, delete falls back', async () => {
    await withServer({}, async ({ base }) => {
      const put = (name, body) => fetch(`${base}/manage/assets/files/${encodeURIComponent(name)}`, { method: 'PUT', headers: admin, body });
      const own = SVG.replace('<rect', '<circle r="1"/><rect');
      assert.equal((await put('logo.svg', own)).status, 200);
      assert.equal(await (await fetch(`${base}/static-assets/logo.svg`, { headers: viewer })).text(), own);
      assert.equal((await put('badge.png', PNG)).status, 200);
      assert.equal((await fetch(`${base}/static-assets/badge.png`, { headers: viewer })).headers.get('content-type'), 'image/png');

      assert.equal((await put('fake.png', SVG)).status, 400);
      assert.equal((await put('evil.svg', '<svg onload="alert(1)"></svg>')).status, 400);
      assert.equal((await put('evil2.svg', '<svg><script>alert(1)</script></svg>')).status, 400);
      assert.equal((await put('x.js', 'alert(1)')).status, 400);
      assert.equal((await put('../up.svg', SVG)).status, 400);
      assert.equal((await put('.hidden.svg', SVG)).status, 400);
      assert.equal((await put('big.png', Buffer.concat([PNG, Buffer.alloc(3000)]))).status, 413);
      assert.equal((await put('third.svg', SVG)).status, 200);
      assert.equal((await put('fourth.svg', SVG)).status, 413, 'more than maxAssetFiles');

      const list = await (await fetch(`${base}/manage/assets`, { headers: admin })).json();
      assert.deepEqual(list.files.map(f => `${f.name}:${f.source}`), ['badge.png:grafana', 'logo.svg:grafana', 'third.svg:grafana']);

      const del = await fetch(`${base}/manage/assets/files/logo.svg`, { method: 'DELETE', headers: admin });
      assert.equal(del.status, 204);
      assert.equal(await (await fetch(`${base}/static-assets/logo.svg`, { headers: viewer })).text(), SVG, 'the default again');
      assert.equal((await fetch(`${base}/manage/assets/files/logo.svg`, { method: 'DELETE', headers: admin })).status, 404);
    });
  });

  it('entries: saved over the defaults, validated, file must exist, delete falls back', async () => {
    await withServer({}, async ({ base }) => {
      const put = (key, entry) => fetch(`${base}/manage/assets/entries/${key}`, { method: 'PUT', headers: { ...admin, 'Content-Type': 'application/json' }, body: JSON.stringify(entry) });
      const r = await put('cta-button', { background: '#15803d', color: '#ffffff', light: { background: '#2e063d' } });
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), { key: 'cta-button', entry: { background: '#15803d', color: '#ffffff', light: { background: '#2e063d' } } });
      assert.equal((await put('new-logo', { file: 'logo.svg', fit: 'cover' })).status, 200);
      assert.equal((await put('missing', { file: 'nope.svg' })).status, 400);
      assert.equal((await put('bad', { background: 'url(https://evil.example/x.png)' })).status, 400);
      assert.equal((await put('__proto__', { icon: 'add' })).status, 404);
      assert.equal((await fetch(`${base}/manage/assets/entries/x`, { method: 'PUT', headers: admin, body: '{' })).status, 400);

      const manifest = await (await fetch(`${base}/api/assets`, { headers: viewer })).json();
      assert.deepEqual(manifest, {
        'brand-logo': { file: 'logo.svg', fit: 'contain' },
        'cta-button': { background: '#15803d', color: '#ffffff', light: { background: '#2e063d' } },
        'new-logo': { file: 'logo.svg', fit: 'cover' },
      });

      assert.equal((await fetch(`${base}/manage/assets/entries/cta-button`, { method: 'DELETE', headers: admin })).status, 204);
      assert.deepEqual((await (await fetch(`${base}/api/assets`, { headers: viewer })).json())['cta-button'], { background: '#000000' });
      assert.equal((await fetch(`${base}/manage/assets/entries/cta-button`, { method: 'DELETE', headers: admin })).status, 404);
    });
  });

  it('concurrent entry saves are not lost', async () => {
    await withServer({}, async ({ base }) => {
      await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          fetch(`${base}/manage/assets/entries/k${i}`, { method: 'PUT', headers: admin, body: JSON.stringify({ icon: 'add' }) }),
        ),
      );
      const { overrides } = await (await fetch(`${base}/manage/assets`, { headers: admin })).json();
      assert.equal(Object.keys(overrides).length, 8);
    });
  });
});
