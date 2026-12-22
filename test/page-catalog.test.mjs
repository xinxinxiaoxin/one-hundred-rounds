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
    const provider = initial.split('/')[0];
    const catalog = watchCatalog(id, { folder, config, read: async () => ({
      providers: [{ id: provider, name: provider }],
      models: [{ id: await readFile(file, 'utf8'), provider }],
    }) });
    t.after(() => catalog.close());
    return file;
  }
  const file = await start(first, 'first/model');
  await start(second, 'second/model');
  const index = await snapshot(folder, first, row => row.providers?.[0]?.modelCount === 1);
  assert.equal(index.models, undefined);
  const firstModels = await readSnapshot(folder, `${first}-0`);
  assert.equal(firstModels.models[0].id, 'first/model');
  assert.equal(firstModels.version, index.providers[0].version);
  await snapshot(folder, second, row => row.providers?.[0]?.id === 'second');
  const updated = 'first/"updated"\nnew name';
  await writeFile(file, updated);
  await snapshot(folder, first, row => row.revision !== index.revision);
  assert.equal((await readSnapshot(folder, `${first}-0`)).models[0].id, updated);
  assert.equal((await readSnapshot(folder, `${second}-0`)).models[0].id, 'second/model');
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
  const recovered = await snapshot(folder, id, row => Array.isArray(row.providers));
  assert.deepEqual(recovered.providers, []);
});

test('a configuration change during a read triggers an immediate follow-up without publishing stale selections', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'round-guard-page-'));
  const id = '5'.repeat(32);
  let reads = 0;
  const catalog = watchCatalog(id, { folder, config: folder, read: async () => {
    reads++;
    if (reads === 1) {
      await writeFile(join(folder, 'providers.json'), '{}');
      await delay(180);
      return { providers: [{ id: 'disabled' }], models: [] };
    }
    return { providers: [], models: [] };
  } });
  t.after(() => catalog.close());
  const first = await snapshot(folder, id, () => true);
  assert.deepEqual(first.providers, []);
  assert.ok(reads >= 2);
});

test('opening uses the first current index and skips missing, expired or mismatched data', async () => {
  const source = await readFile(new URL('../ui/catalog.js', import.meta.url), 'utf8');
  const id = '4'.repeat(32);
  const now = 100000;
  const current = { id, updatedAt: now - 50, startedAt: now - 60, providers: [], revision: 'v1' };
  async function load(observed, confirm = false, saving = false) {
    let clock = now;
    const context = {
      id, confirm, saving, Date: { now: () => clock },
      setTimeout: (callback, ms) => { clock += ms; callback(); },
      read: async () => {
        assert.ok(observed.length, 'unnecessary catalog request');
        return observed.shift();
      },
    };
    const actual = await runInNewContext(`${source}\ncatalogId = id; readCatalog = read; requestCatalog(confirm, saving);`, context);
    assert.equal(observed.length, 0);
    return actual;
  }
  assert.equal(await load([current]), current);
  const fresh = { ...current, updatedAt: now + 40, startedAt: now + 40 };
  const watched = { ...current, watching: true };
  assert.equal(await load([watched], true, true), watched);
  assert.equal(await load([current, fresh], true, true), fresh);
  assert.equal(await load([{ ...watched, updatedAt: now - 4000, startedAt: now - 4100 }, fresh], true, true), fresh);
  assert.equal(await load([{ ...current, watching: true }, fresh], true), fresh);
  assert.equal(await load([undefined, { ...current, id: 'x' }, { ...current, updatedAt: 1 },
    { id, updatedAt: now - 5, error: 'gateway offline' }, fresh]), fresh);
  const inFlight = { ...current, updatedAt: now };
  assert.equal(await load([inFlight, fresh], true), fresh);
  await assert.rejects(load([current, { ...fresh, error: 'offline' }], true), /offline/);
});

test('a reopened settings frame retries only the bridge write limit and merges the latest options', async () => {
  const source = await readFile(new URL('../ui/catalog.js', import.meta.url), 'utf8');
  const delays = [];
  let reads = 0;
  const checks = [];
  let writes = 0;
  const bridge = {
    get: async () => ({ enabled: false, other: ++reads }),
    async set(options) {
      if (++writes === 1) throw new Error('a page sets its options once a second at most');
      if (writes > 2) throw new Error('offline');
      return options;
    },
  };
  const update = runInNewContext(source + '\nupdateOptions', {
    magpie: { options: bridge },
    setTimeout: (callback, ms) => { delays.push(ms); callback(); },
  });
  const saved = await update(async options => {
    checks.push(options.other);
    return { ...options, enabled: true };
  });
  assert.equal(saved.enabled, true);
  assert.equal(saved.other, 2);
  assert.deepEqual(checks, [1, 2]);
  assert.deepEqual(delays, [1050]);
  await assert.rejects(update(options => options), /offline/);
  assert.equal(writes, 3);
});

test('the model picker reads only one provider at a time and rejects a reused slot from a changed directory', async () => {
  const source = await readFile(new URL('../ui/catalog.js', import.meta.url), 'utf8');
  const id = '6'.repeat(32);
  const providers = ['first', 'second'].map(id => ({ id, modelCount: 3, version: id }));
  const reads = [];
  const read = async file => {
    reads.push(file);
    return { id, provider: 'second', version: 'second', models: [
      { id: 'second/model', name: 'GPT 6' },
      { id: 'second/other', name: 'GPT 6' },
      { id: 'second/mini', name: 'second/mini' },
    ] };
  };
  const models = runInNewContext(`${source}\nreadCatalog = read; requestModels;`, { read });
  const directory = { id, providers };
  const choices = await models(directory, 'second');
  assert.equal(choices[0].id, 'second/model');
  assert.deepEqual(choices.map(model => model.name), ['GPT 6 · model', 'GPT 6 · other', 'mini']);
  assert.equal(await models(directory, 'second'), choices);
  assert.deepEqual(reads, [`${id}-1`]);
  await assert.rejects(models(directory, 'first'), /刷新/);
});
