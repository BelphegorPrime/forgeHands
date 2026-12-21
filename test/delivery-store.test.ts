import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DeliveryStore } from '#src/store/deliveries.js';

const day = 24 * 60 * 60 * 1000;

test('delivery deduplication retains fresh records, drops expired ones and persists concurrent completions', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'delivery-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'deliveries.json');
  const now = Date.now();
  await writeFile(file, JSON.stringify({ fresh: now - 6 * day, expired: now - 8 * day, malformed: 'yesterday' }));
  const store = new DeliveryStore(file);
  await store.load();

  assert.equal(store.acquire('fresh'), 'completed');
  assert.equal(store.has('expired'), false);
  assert.equal(store.has('malformed'), false);
  store.records.set('expired-in-memory', now - 8 * day);
  assert.equal(store.acquire('expired-in-memory'), 'new');
  assert.equal(store.records.has('expired-in-memory'), false);
  assert.equal(store.acquire('expired-in-memory'), 'inflight');
  store.release('expired-in-memory');
  assert.equal(store.acquire('expired-in-memory'), 'new');

  store.records.set('remove-on-mark', now - 8 * day);
  await Promise.all([store.mark('a'), store.mark('b')]);
  const reloaded = new DeliveryStore(file);
  await reloaded.load();
  assert.deepEqual([...reloaded.records.keys()].sort(), ['a', 'b', 'fresh']);
});

test('delivery deduplication rejects an invalid file instead of silently resetting it', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'delivery-corrupt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'deliveries.json');
  for (const invalid of ['null', '[]', 'unexpected']) {
    await writeFile(file, invalid);
    await assert.rejects(new DeliveryStore(file).load());
    assert.equal(await readFile(file, 'utf8'), invalid);
  }
});

test('a failed delivery-store write does not poison the next save after the filesystem recovers', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'delivery-write-recovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const parent = join(dir, 'state');
  const file = join(parent, 'deliveries.json');
  const store = new DeliveryStore(file);
  await writeFile(parent, 'not a directory');
  await assert.rejects(store.mark('finished-before-recovery'));

  await rm(parent);
  await mkdir(parent);
  await store.mark('finished-after-recovery');
  const reloaded = new DeliveryStore(file);
  await reloaded.load();
  assert.equal(reloaded.acquire('finished-before-recovery'), 'completed');
  assert.equal(reloaded.acquire('finished-after-recovery'), 'completed');
});

test('a damaged delivery store stops the start with a message that names the backup', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'delivery-store-damaged-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'deliveries.json');
  await writeFile(file, '{"fresh": ');
  const store = new DeliveryStore(file);
  await assert.rejects(store.load(), (error: Error) => {
    assert.match(error.message, /Invalid delivery store/);
    assert.ok(error.message.includes(file + '.bak'), error.message);
    return true;
  });
});

test('a delivery write keeps the previous generation as deliveries.json.bak', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'delivery-store-bak-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'deliveries.json');
  const store = new DeliveryStore(file);
  await store.mark('a');
  const first = await readFile(file, 'utf8');
  await store.mark('b');
  assert.equal(await readFile(file + '.bak', 'utf8'), first);
  assert.deepEqual(Object.keys(JSON.parse(await readFile(file, 'utf8'))).sort(), ['a', 'b']);
});
