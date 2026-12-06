import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { watchCatalog } from '../lib/page-catalog.mjs';

async function readSnapshot(folder, id) {
  const source = await readFile(join(folder, `${id}.js`), 'utf8');
  const script = {};
  runInNewContext(source, { document: { currentScript: script } });
  return structuredClone(script.roundCatalog);
}

async function snapshot(folder, id, matches) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const value = await readSnapshot(folder, id).catch(() => null);
    if (value && matches(value)) return value;
    await delay(30);
  }
  assert.fail('The catalog snapshot was not updated');
}

test('independent Magpie configurations sharing a local checkout publish separate enabled catalogs', async t => {
  const work = await mkdtemp(join(tmpdir(), 'round-guard-page-'));
  const folder = join(work, 'assets');
  const first = '1'.repeat(32);
  const second = '2'.repeat(32);
  async function start(id, initial) {
    const config = join(work, id);
    await mkdir(config);
    const file = join(config, 'providers.json');
    await writeFile(file, initial);
    const catalog = watchCatalog(id, { folder, config, read: async () => ({ models: [{ id: await readFile(file, 'utf8') }], providers: [] }) });
    t.after(() => catalog.close());
    return file;
  }
  const file = await start(first, 'first/model');
  await start(second, 'second/model');
  await snapshot(folder, first, row => row.models[0].id === 'first/model');
  await snapshot(folder, second, row => row.models[0].id === 'second/model');
  const updated = 'first/"updated"\nnew name';
  await writeFile(file, updated);
  await snapshot(folder, first, row => row.models[0].id === updated);
  assert.equal((await readSnapshot(folder, second)).models[0].id, 'second/model');
});

test('a late-starting gateway recovers the catalog without a settings write', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'round-guard-page-'));
  const id = '3'.repeat(32);
  let ready = false;
  const catalog = watchCatalog(id, { folder, config: folder, read: async () => {
    if (!ready) throw new Error('fixture gateway offline');
    return { providers: [], models: [] };
  } });
  t.after(() => catalog.close());
  await snapshot(folder, id, row => row.error);
  ready = true;
  const recovered = await snapshot(folder, id, row => Array.isArray(row.models));
  assert.deepEqual(recovered.providers, []);
});

test('opening the page waits for a new catalog before displaying or reporting an error', async () => {
  const source = await readFile(new URL('../ui/catalog.js', import.meta.url), 'utf8');
  const id = '4'.repeat(32);
  const old = { id, updatedAt: 1, models: [{ id: 'old/disabled' }] };
  const current = { id, updatedAt: 2, models: [{ id: 'live/selected' }] };
  for (const previous of [old, { id, updatedAt: 1, error: 'gateway offline' }]) {
    const observed = [previous, previous, current];
    const context = {
      id, read: async () => observed.shift(),
      setTimeout: (callback, ms) => setTimeout(callback, Math.min(ms, 1)),
    };
    const actual = await runInNewContext(`${source}\ncatalogId = id; readCatalog = read; requestCatalog();`, context);
    assert.deepEqual(actual.models, current.models);
    assert.equal(observed.length, 0);
  }
});
