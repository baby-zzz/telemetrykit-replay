// HTTP GET /api/sessions filtering, sorting, metadata lists, and pagination tests.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { config } from '../lib.js';
import { createApp, ReplayStore } from '../server.js';

async function withStoreServer(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'replay-api-'));
  const cfg = { ...config({}), dataDir: dir, retentionDays: 7, maxKeepDays: 90 };
  const store = new ReplayStore(cfg);
  await store.load();
  const verifier = { async verify() { throw new Error('unused'); } };
  const log = { info() {}, warn() {}, error() {} };
  const server = http.createServer(createApp(cfg, { store, verifier, log }));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ base, store });
  } finally {
    await new Promise(r => server.close(r));
    await fs.rm(dir, { recursive: true, force: true });
  }
}

const makeMeta = (id, over = {}) => ({
  sessionId: id,
  userId: 'user-1',
  app: 'baby-zzz',
  version: '1.1.0',
  platform: 'android',
  environment: 'development',
  createdAt: '2026-12-10T12:00:00.000Z',
  updatedAt: '2026-12-10T12:05:00.000Z',
  firstEventAt: '2026-12-10T12:00:05.000Z',
  lastEventAt: '2026-12-10T12:04:55.000Z',
  bytes: 1024,
  chunks: 1,
  ...over,
});

const getJson = async (base, query = '') => {
  const res = await fetch(`${base}/api/sessions${query}`);
  assert.equal(res.status, 200);
  return res.json();
};

describe('GET /api/sessions', () => {
  it('filters by from/to dates (ISO-8601 and epoch ms, inclusive bounds, createdAt fallback)', async () => {
    await withStoreServer(async ({ base, store }) => {
      await store.saveMeta(makeMeta('sess-old', {
        firstEventAt: '2026-12-01T10:00:00.000Z',
        createdAt: '2026-12-01T10:00:00.000Z',
        updatedAt: '2026-12-01T10:05:00.000Z',
      }));
      await store.saveMeta(makeMeta('sess-mid', {
        firstEventAt: '2026-12-10T12:00:00.000Z',
        createdAt: '2026-12-10T12:00:00.000Z',
        updatedAt: '2026-12-10T12:10:00.000Z',
      }));
      await store.saveMeta(makeMeta('sess-nofirst', {
        firstEventAt: null,
        createdAt: '2026-12-12T08:00:00.000Z',
        updatedAt: '2026-12-12T08:05:00.000Z',
      }));
      await store.saveMeta(makeMeta('sess-new', {
        firstEventAt: '2026-12-13T01:00:00.000Z',
        createdAt: '2026-12-13T01:00:00.000Z',
        updatedAt: '2026-12-13T01:10:00.000Z',
      }));

      // ISO-8601 inclusive boundaries
      const range = await getJson(
        base,
        '?from=2026-12-10T12:00:00.000Z&to=2026-12-12T08:00:00.000Z',
      );
      assert.deepEqual(range.sessions.map(s => s.sessionId), ['sess-nofirst', 'sess-mid']);
      assert.equal(range.total, 2);

      // Epoch ms
      const fromEpoch = Date.parse('2026-12-12T08:00:00.000Z');
      const toEpoch = Date.parse('2026-12-13T01:00:00.000Z');
      const epochRes = await getJson(base, `?from=${fromEpoch}&to=${toEpoch}`);
      assert.deepEqual(epochRes.sessions.map(s => s.sessionId), ['sess-new', 'sess-nofirst']);

      // Invalid from/to does not fail or drop sessions
      const badDate = await getJson(base, '?from=not-a-date&to=also-bad');
      assert.equal(badDate.total, 4);
    });
  });

  it('filters by platform, env, user, kept and returns global platforms/environments lists', async () => {
    await withStoreServer(async ({ base, store }) => {
      const future = new Date(Date.now() + 7 * 86400 * 1000).toISOString();
      const past = new Date(Date.now() - 1000).toISOString();
      await store.saveMeta(makeMeta('sess-a1', { userId: 'u1', platform: 'android', environment: 'development', updatedAt: '2026-12-13T01:00:00.000Z' }));
      await store.saveMeta(makeMeta('sess-i1', { userId: 'u1', platform: 'ios', environment: 'production', keepUntil: future, keepReason: 'BZ-1', updatedAt: '2026-12-13T02:00:00.000Z' }));
      await store.saveMeta(makeMeta('sess-d1', { userId: 'u2', platform: 'desktop', environment: 'development', keepUntil: past, keepReason: 'expired', updatedAt: '2026-12-13T03:00:00.000Z' }));
      // Zero-chunk sessions are never listed and don't populate dropdowns
      await store.saveMeta(makeMeta('sess-empty', { chunks: 0, platform: 'web', environment: 'staging' }));

      const android = await getJson(base, '?platform=android&env=development');
      assert.deepEqual(android.sessions.map(s => s.sessionId), ['sess-a1']);
      assert.deepEqual(android.platforms, ['android', 'desktop', 'ios']);
      assert.deepEqual(android.environments, ['development', 'production']);

      const kept = await getJson(base, '?kept=1');
      assert.deepEqual(kept.sessions.map(s => s.sessionId), ['sess-i1']);

      const byUser = await getJson(base, '?user=u1&platform=ios&env=production');
      assert.deepEqual(byUser.sessions.map(s => s.sessionId), ['sess-i1']);
    });
  });

  it('sorts newest-first and handles page/pageSize/totalPages edge cases and legacy limit', async () => {
    await withStoreServer(async ({ base, store }) => {
      for (let i = 1; i <= 30; i++) {
        const ts = new Date(Date.UTC(2026, 11, 1, 0, i, 0)).toISOString();
        await store.saveMeta(makeMeta(`sess-${String(i).padStart(2, '0')}`, {
          createdAt: ts,
          updatedAt: ts,
          firstEventAt: ts,
        }));
      }

      // Default page=1, pageSize=25, newest first (sess-30 down to sess-06)
      const p1 = await getJson(base);
      assert.equal(p1.total, 30);
      assert.equal(p1.page, 1);
      assert.equal(p1.pageSize, 25);
      assert.equal(p1.totalPages, 2);
      assert.equal(p1.retentionDays, 7);
      assert.equal(p1.maxKeepDays, 90);
      assert.equal(p1.sessions.length, 25);
      assert.equal(p1.sessions[0].sessionId, 'sess-30');
      assert.equal(p1.sessions[24].sessionId, 'sess-06');

      // Page 2 with remainder
      const p2 = await getJson(base, '?page=2&pageSize=25');
      assert.equal(p2.page, 2);
      assert.equal(p2.totalPages, 2);
      assert.deepEqual(p2.sessions.map(s => s.sessionId), ['sess-05', 'sess-04', 'sess-03', 'sess-02', 'sess-01']);

      // Page past end returns empty slice, preserving total & totalPages
      const p3 = await getJson(base, '?page=3&pageSize=25');
      assert.equal(p3.page, 3);
      assert.equal(p3.total, 30);
      assert.equal(p3.totalPages, 2);
      assert.deepEqual(p3.sessions, []);

      // Clamping invalid page & excessive/non-positive pageSize
      const clamped = await getJson(base, '?page=-4&pageSize=999');
      assert.equal(clamped.page, 1);
      assert.equal(clamped.pageSize, 200);
      assert.equal(clamped.totalPages, 1);
      assert.equal(clamped.sessions.length, 30);

      const zeroSize = await getJson(base, '?page=0&pageSize=0');
      assert.equal(zeroSize.page, 1);
      assert.equal(zeroSize.pageSize, 25);

      // Legacy limit honored when page and pageSize are omitted
      const legacy = await getJson(base, '?limit=5');
      assert.equal(legacy.page, 1);
      assert.equal(legacy.pageSize, 5);
      assert.equal(legacy.total, 30);
      assert.equal(legacy.totalPages, 6);
      assert.deepEqual(legacy.sessions.map(s => s.sessionId), ['sess-30', 'sess-29', 'sess-28', 'sess-27', 'sess-26']);

      // page takes precedence over legacy limit
      const pagedOverLimit = await getJson(base, '?page=2&limit=5');
      assert.equal(pagedOverLimit.page, 2);
      assert.equal(pagedOverLimit.pageSize, 25);
      assert.equal(pagedOverLimit.sessions.length, 5);
    });
  });

  it('returns empty paginated payload when no sessions match', async () => {
    await withStoreServer(async ({ base }) => {
      const empty = await getJson(base, '?page=1&pageSize=25');
      assert.deepEqual(empty, {
        sessions: [],
        total: 0,
        page: 1,
        pageSize: 25,
        totalPages: 1,
        retentionDays: 7,
        maxKeepDays: 90,
        platforms: [],
        environments: [],
      });
    });
  });
});
