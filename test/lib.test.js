import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { config, sampled, sampleRateForIssuer, signUploadToken, verifyUploadToken, JwtVerifier, checkChunk, corsHeaders } from '../lib.js';
import { createApp, ReplayStore } from '../server.js';

const ISS = 'https://auth.example/realms/baby-zzz';
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };
const fetchJwks = async () => ({ ok: true, json: async () => ({ keys: [jwk] }) });

function jwt(claims, { kid = 'k1', key = privateKey } = {}) {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const s = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), key).toString('base64url');
  return `${h}.${p}.${s}`;
}
const good = (over = {}) => ({ iss: ISS, sub: 'user-1', typ: 'Bearer', azp: 'baby-zzz-app', exp: Math.floor(Date.now() / 1000) + 300, ...over });

test('sampling is deterministic and honours the bounds', () => {
  assert.equal(sampled('abcdef', 1), true);
  assert.equal(sampled('abcdef', 0), false);
  const ids = Array.from({ length: 2000 }, (_, i) => `session${i}`);
  const share = ids.filter(id => sampled(id, 0.1)).length / ids.length;
  assert.ok(share > 0.05 && share < 0.15, `share ${share}`);
  assert.equal(sampled('session7', 0.3), sampled('session7', 0.3));
});

test('upload tokens: valid, tampered, expired', () => {
  const key = crypto.randomBytes(32);
  const t = signUploadToken(key, { sid: 'abcdef12', sub: 'u', exp: Date.now() / 1000 + 60 });
  assert.equal(verifyUploadToken(key, t).sid, 'abcdef12');
  assert.equal(verifyUploadToken(crypto.randomBytes(32), t), null);
  const [body, mac] = t.split('.');
  const forged = Buffer.from(JSON.stringify({ sid: 'other123', sub: 'u', exp: 9e9 })).toString('base64url');
  assert.equal(verifyUploadToken(key, `${forged}.${mac}`), null);
  assert.equal(verifyUploadToken(key, `${body}.${mac}.x`), null);
  assert.equal(verifyUploadToken(key, signUploadToken(key, { sid: 'abcdef12', sub: 'u', exp: 1 })), null);
});

test('JWT verifier applies the API rules', async () => {
  const v = new JwtVerifier({ issuers: [ISS], allowedClients: ['baby-zzz-app'], fetchImpl: fetchJwks });
  assert.equal((await v.verify(jwt(good()))).sub, 'user-1');
  await assert.rejects(v.verify(jwt(good({ iss: 'https://evil/realms/x' }))), /issuer/);
  await assert.rejects(v.verify(jwt(good({ typ: 'ID' }))), /typ/);
  await assert.rejects(v.verify(jwt(good({ azp: 'other' }))), /azp/);
  await assert.rejects(v.verify(jwt(good({ exp: 10 }))), /expired/);
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  await assert.rejects(v.verify(jwt(good(), { key: other })), /signature/);
  await assert.rejects(v.verify('a.b'), /malformed/);
});

test('chunk tripwires reject tokens, raster images and plugin events', () => {
  const ok = JSON.stringify([{ type: 4, timestamp: 1, data: { href: 'https://babyzzz.app/' } }]);
  assert.ok(checkChunk(ok).events);
  assert.match(checkChunk(JSON.stringify([{ type: 3, timestamp: 1, data: { t: 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.sig' } }])).error, /forbidden/);
  assert.match(checkChunk(JSON.stringify([{ type: 3, timestamp: 1, data: { src: `data:image/jpeg;base64,${'A'.repeat(300)}` } }])).error, /forbidden/);
  assert.ok(checkChunk(JSON.stringify([{ type: 3, timestamp: 1, data: { css: 'url("data:image/svg+xml;charset=utf-8,%3Csvg")' } }])).events, 'inline SVG icons in CSS are fine');
  assert.match(checkChunk(JSON.stringify([{ type: 6, timestamp: 1, data: {} }])).error, /plugin/);
  assert.match(checkChunk('{}').error, /array/);
});

test('CORS only for allowed origins', () => {
  assert.deepEqual(corsHeaders('https://evil.example', ['https://babyzzz.app']), {});
  assert.equal(corsHeaders('https://babyzzz.app', ['https://babyzzz.app'])['Access-Control-Allow-Origin'], 'https://babyzzz.app');
});

async function withServer(over, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'replay-'));
  const cfg = {
    ...config({}),
    dataDir: dir,
    issuers: [ISS],
    allowedClients: ['baby-zzz-app'],
    allowedOrigins: ['https://babyzzz.app'],
    maxSessionsPerUserPerDay: 2,
    maxSessionBytes: 4000,
    ...over,
  };
  const store = new ReplayStore(cfg);
  await store.load();
  const log = { info() {}, warn() {}, error() {} };
  const verifier = new JwtVerifier({ issuers: cfg.issuers, allowedClients: cfg.allowedClients, fetchImpl: fetchJwks });
  const server = http.createServer(createApp(cfg, { store, verifier, log }));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ base, store, dir });
  } finally {
    server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

const startSession = (base, sid, token = jwt(good())) =>
  fetch(`${base}/ingest/session`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Origin: 'https://babyzzz.app' },
    body: JSON.stringify({ sessionId: sid, app: 'baby-zzz', version: '1.0.0+42', platform: 'android', environment: 'development' }),
  });
const gz = events => zlib.gzipSync(Buffer.from(JSON.stringify(events)));
const upload = (base, token, seq, body) => fetch(`${base}/ingest/chunk?seq=${seq}`, { method: 'POST', headers: { Authorization: `Replay ${token}`, Origin: 'https://babyzzz.app' }, body });

test('ingest: session, chunks, caps, playback API, retention', async () => {
  await withServer({}, async ({ base, store }) => {
    assert.equal((await startSession(base, 'sess0001', 'garbage')).status, 401);
    const res = await startSession(base, 'sess0001');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), 'https://babyzzz.app');
    const { record, token } = await res.json();
    assert.equal(record, true);

    const events = [
      { type: 4, timestamp: 1000, data: { href: 'https://babyzzz.app/monitor', width: 400, height: 800 } },
      { type: 2, timestamp: 1001, data: {} },
    ];
    assert.equal((await upload(base, token, 0, gz(events))).status, 204);
    assert.equal((await upload(base, token, 0, gz(events))).status, 204, 'retry is idempotent');
    assert.equal((await upload(base, token, 1, Buffer.from('not gzip at all, really'))).status, 400);
    assert.equal((await upload(base, token, 1, gz([{ type: 6, timestamp: 2, data: {} }]))).status, 422);
    assert.equal((await upload(base, 'forged.token', 1, gz(events))).status, 401);
    assert.equal(store.index.get('sess0001').chunks, 1);

    // another user cannot take over the session id
    assert.equal((await startSession(base, 'sess0001', jwt(good({ sub: 'user-2' })))).status, 403);

    // per-session byte cap
    const big = gz(Array.from({ length: 80 }, (_, i) => ({ type: 3, timestamp: 2000 + i, data: { r: crypto.randomBytes(64).toString('hex') } })));
    assert.equal((await upload(base, token, 2, big)).status, 429);

    // per-user daily cap (2 in this test)
    assert.equal((await (await startSession(base, 'sess0002')).json()).record, true);
    assert.equal((await (await startSession(base, 'sess0003')).json()).reason, 'user limit');

    // disallowed origin
    const evil = await fetch(`${base}/ingest/session`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
    assert.equal(evil.status, 403);

    // player API
    const list = await (await fetch(`${base}/api/sessions?user=user-1`)).json();
    assert.deepEqual(
      list.sessions.map(s => s.sessionId),
      ['sess0001'],
    );
    const one = await (await fetch(`${base}/api/sessions/sess0001`)).json();
    assert.equal(one.events.length, 2);
    assert.equal(one.meta.version, '1.0.0+42', 'the build number keeps its +');
    assert.equal((await fetch(`${base}/api/sessions/nosuch01`)).status, 404);

    // retention
    assert.equal(await store.sweep(Date.now() + 15 * 24 * 3600 * 1000), 2);
    assert.equal(store.index.size, 0);
  });
});

test('ingest: a watch session keeps its form factor and screen shape', async () => {
  await withServer({}, async ({ base, store }) => {
    const start = (sessionId, device) => fetch(`${base}/ingest/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt(good())}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, app: 'baby-zzz', version: '1', platform: 'wearos', environment: 'development', ...device }),
    });
    assert.equal((await start('watch001', { formFactor: 'watch', screenShape: 'round', sdkName: 'telemetrykit-android', sdkVersion: '0.13.0' })).status, 200);
    assert.equal((await start('watch002', { formFactor: 'toaster', screenShape: 7 })).status, 200);
    const [known, unknown] = ['watch001', 'watch002'].map(id => store.index.get(id));
    assert.deepEqual([known.platform, known.formFactor, known.screenShape], ['wearos', 'watch', 'round']);
    assert.deepEqual([known.sdkName, known.sdkVersion], ['telemetrykit-android', '0.13.0']);
    assert.equal('sdkVersion' in unknown, false);
    assert.deepEqual([unknown.formFactor, unknown.screenShape], [undefined, undefined]);
  });
});

test('ingest: sampling rate 0 records nothing', async () => {
  await withServer({ sampleRate: 0 }, async ({ base, store }) => {
    const body = await (await startSession(base, 'sess0009')).json();
    assert.deepEqual(body, { record: false, reason: 'sampling' });
    assert.equal(store.index.size, 0);
  });
});

test('always-record list overrides the sample rate', async () => {
  await withServer({ sampleRate: 0, alwaysRecord: ['tester-1'] }, async ({ base }) => {
    assert.equal((await (await startSession(base, 'sess0010', jwt(good({ sub: 'tester-1' })))).json()).record, true);
    assert.equal((await (await startSession(base, 'sess0011')).json()).reason, 'sampling');
  });
});

test('retention defaults to 7 days', () => {
  assert.equal(config({}).retentionDays, 7);
});

const recorded = async (base, sid, sub = 'user-1') => {
  const { token } = await (await startSession(base, sid, jwt(good({ sub })))).json();
  assert.equal((await upload(base, token, 0, gz([{ type: 4, timestamp: 1, data: {} }, { type: 2, timestamp: 2, data: {} }]))).status, 204);
};
const DAY = 24 * 3600 * 1000;

test('player keep: same-origin only, survives retention until keepUntil, unkeep', async () => {
  await withServer({ maxSessionsPerUserPerDay: 10 }, async ({ base, store }) => {
    await recorded(base, 'keep0001');
    await recorded(base, 'keep0002');
    const host = new URL(base).host;
    const keep = (sid, body, origin = `http://${host}`, method = 'POST') =>
      fetch(`${base}/api/sessions/${sid}/keep`, { method, headers: { 'Content-Type': 'application/json', Origin: origin }, body: method === 'POST' ? JSON.stringify(body) : undefined });

    assert.equal((await keep('keep0001', { days: 30, reason: 'BZ-0011' }, 'https://evil.example')).status, 403);
    assert.equal((await fetch(`${base}/api/sessions/keep0001/keep`, { method: 'POST', body: '{}' })).status, 403, 'no Origin');
    assert.equal((await keep('keep0001', { days: 30 })).status, 400, 'reason required');
    assert.equal((await keep('keep0001', { days: 0, reason: 'x' })).status, 400);
    assert.equal((await keep('nosuch01', { days: 30, reason: 'x' })).status, 404);
    const res = await keep('keep0001', { days: 365, reason: 'BZ-0011 <b>' });
    assert.equal(res.status, 200);
    const meta = store.index.get('keep0001');
    assert.equal(meta.keepReason, 'BZ-0011 b');
    assert.equal(meta.keptBy, 'player');
    assert.ok(Date.parse(meta.keepUntil) - Date.now() <= 90 * DAY + 1000, 'capped at maxKeepDays');

    const kept = await (await fetch(`${base}/api/sessions?kept=1`)).json();
    assert.deepEqual(kept.sessions.map(s => s.sessionId), ['keep0001']);

    // 8 days later only the unkept session goes; after the keep expires the kept one goes too
    assert.equal(await store.sweep(Date.now() + 8 * DAY), 1);
    assert.ok(store.index.has('keep0001'));
    assert.equal(await store.sweep(Date.now() + 91 * DAY), 1);
    assert.equal(store.index.size, 0);
  });
});

test('player unkeep returns the session to normal retention', async () => {
  await withServer({}, async ({ base, store }) => {
    await recorded(base, 'keep0003');
    const host = new URL(base).host;
    const opts = method => ({ method, headers: { 'Content-Type': 'application/json', Origin: `http://${host}` }, body: method === 'POST' ? '{"days":30,"reason":"t"}' : undefined });
    assert.equal((await fetch(`${base}/api/sessions/keep0003/keep`, opts('POST'))).status, 200);
    assert.equal((await fetch(`${base}/api/sessions/keep0003/keep`, opts('DELETE'))).status, 200);
    assert.equal(store.index.get('keep0003').keepUntil, undefined);
    assert.equal(await store.sweep(Date.now() + 8 * DAY), 1);
  });
});

test('kept storage budget', async () => {
  await withServer({ maxKeptBytes: 1, maxSessionsPerUserPerDay: 10 }, async ({ base }) => {
    await recorded(base, 'keep0004');
    const host = new URL(base).host;
    const res = await fetch(`${base}/api/sessions/keep0004/keep`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: `http://${host}` }, body: '{"days":30,"reason":"t"}' });
    assert.equal(res.status, 409);
  });
});

test('admin API: off without a secret, bearer secret, delete by user, keep for the session owner only', async () => {
  await withServer({}, async ({ base }) => {
    assert.equal((await fetch(`${base}/admin/users/user-1`, { method: 'DELETE', headers: { Authorization: 'Bearer ' } })).status, 404);
  });
  const SECRET = 's'.repeat(40);
  await withServer({ adminSecret: SECRET, maxSessionsPerUserPerDay: 10 }, async ({ base, store }) => {
    await recorded(base, 'adm00001');
    await recorded(base, 'adm00002');
    await recorded(base, 'adm00003', 'user-2');
    const call = (method, p, body, secret = SECRET) =>
      fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });

    assert.equal((await call('DELETE', '/admin/users/user-1', undefined, 'wrong')).status, 401);
    assert.equal((await call('POST', '/admin/sessions/adm00001/keep', { userId: 'user-2', days: 30, reason: 'bug-report:7' })).status, 404, 'not the owner');
    const kept = await call('POST', '/admin/sessions/adm00001/keep', { userId: 'user-1', days: 30, reason: 'bug-report:7' });
    assert.equal(kept.status, 200);
    assert.equal(store.index.get('adm00001').keptBy, 'api');

    // account deletion removes kept sessions too, and only that user's
    assert.deepEqual(await (await call('DELETE', '/admin/users/user-1')).json(), { removed: 2 });
    assert.deepEqual([...store.index.keys()], ['adm00003']);
  });
});

test('per-issuer sample rates (REPLAY_SAMPLE_RATES): dev=1 while prod falls back to default', async () => {
  const DEV_ISS = 'https://auth.dev.example/realms/baby-zzz';
  const PROD_ISS = 'https://auth.prod.example/realms/baby-zzz';
  const parsed = config({ REPLAY_SAMPLE_RATE: '0.1', REPLAY_SAMPLE_RATES: `${DEV_ISS}=1` });
  assert.equal(sampleRateForIssuer(parsed, DEV_ISS), 1);
  assert.equal(sampleRateForIssuer(parsed, PROD_ISS), 0.1);
  assert.throws(() => config({ REPLAY_SAMPLE_RATES: 'badentry' }), /<issuer>=<rate>/);
  assert.throws(() => config({ REPLAY_SAMPLE_RATES: `${DEV_ISS}=nope` }), /invalid rate/);

  await withServer({ issuers: [DEV_ISS, PROD_ISS], sampleRate: 0, sampleRates: { [DEV_ISS]: 1 } }, async ({ base }) => {
    const devRes = await fetch(`${base}/ingest/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt(good({ iss: DEV_ISS }))}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'devsess01', app: 'baby-zzz', version: '1', platform: 'android', environment: 'development' }),
    });
    assert.equal((await devRes.json()).record, true);

    const prodRes = await fetch(`${base}/ingest/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt(good({ iss: PROD_ISS }))}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'prodsess1', app: 'baby-zzz', version: '1', platform: 'android', environment: 'production' }),
    });
    assert.deepEqual(await prodRes.json(), { record: false, reason: 'sampling' });
  });
});
