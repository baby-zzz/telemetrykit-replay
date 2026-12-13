// ReplayStore: metadata changes of one session are applied one after the other, and a deleted session stays deleted.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ReplayStore } from '../server.js';

const SID = 'session-0001';
const meta = () => ({ sessionId: SID, userId: 'u1', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), bytes: 0, chunks: 0 });

async function newStore(t) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'replay-store-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const store = new ReplayStore({ dataDir });
  await store.load();
  return store;
}

describe('ReplayStore.updateMeta', () => {
  it('counts every one of many parallel chunk updates', async t => {
    const store = await newStore(t);
    await store.saveMeta(meta());
    await Promise.all(Array.from({ length: 25 }, (_, seq) => store.updateMeta(SID, m => ({ ...m, bytes: m.bytes + 100, chunks: Math.max(m.chunks, seq + 1) }))));
    assert.equal(store.index.get(SID).bytes, 2500);
    assert.equal(store.index.get(SID).chunks, 25);
    const onDisk = JSON.parse(await fs.readFile(path.join(store.dir, SID, 'meta.json'), 'utf8'));
    assert.equal(onDisk.bytes, 2500);
    // no temporary file is left behind
    assert.deepEqual((await fs.readdir(path.join(store.dir, SID))).filter(f => f.endsWith('.tmp')), []);
  });

  it('does not bring a deleted session back', async t => {
    const store = await newStore(t);
    await store.saveMeta(meta());
    await store.removeUser('u1');
    assert.equal(await store.updateMeta(SID, m => ({ ...m, bytes: 1 })), null);
    assert.equal(store.index.has(SID), false);
    await assert.rejects(fs.stat(path.join(store.dir, SID)));
    assert.equal(await store.writeChunk(SID, 0, Buffer.from('x')), null);
  });

  it('keeps going after a change that throws', async t => {
    const store = await newStore(t);
    await store.saveMeta(meta());
    await assert.rejects(store.updateMeta(SID, () => {
      throw new Error('bad change');
    }));
    assert.equal((await store.updateMeta(SID, m => ({ ...m, bytes: 7 }))).bytes, 7);
  });
});
