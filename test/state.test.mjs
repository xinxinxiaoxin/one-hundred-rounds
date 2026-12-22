import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createStore } from '../lib/state.mjs';

async function fixture(t) {
  const folder = await mkdtemp(join(tmpdir(), 'round-guard-state-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = join(folder, 'state.json');
  const read = async () => JSON.parse(await readFile(file, 'utf8')).windows;
  return { file, read, store: createStore(file) };
}

test('a slow failed update stays private while another window commits and a retry waits', async t => {
  const { store, read } = await fixture(t);
  await store.update('slow', window => { window.providers.chosen = { requests: 7 }; });
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const slow = store.update('slow', async window => {
    window.providers.chosen.requests++;
    started.resolve();
    await finish.promise;
    throw new Error('summary failed');
  });
  await started.promise;
  const retry = store.update('slow', window => ++window.providers.chosen.requests);
  await store.update('other', window => ++window.requests);
  const during = await read();
  finish.resolve();
  await assert.rejects(slow, /summary failed/);
  assert.equal(await retry, 8);
  assert.equal(during.slow.providers.chosen.requests, 7);
  assert.equal(during.other.requests, 1);
  assert.equal((await read()).slow.providers.chosen.requests, 8);
});

test('failed replacement rejects all waiting updates and retries start from the last commit', async t => {
  const { file, read, store } = await fixture(t);
  const increment = window => ++window.requests;
  await store.update('one', increment);
  const backup = file + '.previous';
  await rename(file, backup);
  await mkdir(file);
  const pending = ['one', 'two'].map(key => store.update(key, increment));
  const failed = await Promise.allSettled(pending);
  assert.ok(failed.every(result => result.status === 'rejected'));
  assert.equal(failed[0].reason, failed[1].reason, 'simultaneous updates share one failed write');
  await rmdir(file);
  await rename(backup, file);
  await store.update('other', increment);
  const saved = await read();
  assert.equal(saved.one.requests, 1);
  assert.equal(saved.two, undefined);
  assert.equal(await store.update('one', increment), 2);
  assert.equal(await store.update('two', increment), 1);
});

test('a repaired file can be loaded again and returned references cannot mutate saved summaries', async t => {
  const { file, read, store } = await fixture(t);
  await writeFile(file, 'invalid private text');
  await assert.rejects(store.update('one', () => {}), /轮次状态文件无效/);
  const chosen = { requests: 19, compact: { text: 'Saved summary' } };
  await writeFile(file, JSON.stringify({ windows: { one: { seenAt: 1, providers: { chosen } } } }));
  const compact = await store.update('one', window => window.providers.chosen.compact);
  compact.text = 'Detached';
  await store.update('other', window => ++window.requests);
  assert.deepEqual((await read()).one.providers.chosen, chosen);
});

test('concurrent additions retain 512 windows, evicting the oldest idle entries first', async t => {
  const { file, read, store } = await fixture(t);
  const windows = {};
  for (let index = 511; index >= 0; index--) {
    windows['old-' + index] = { seenAt: index, requests: index, providers: {} };
  }
  await writeFile(file, JSON.stringify({ windows }));
  const finish = Promise.withResolvers();
  const slow = store.update('old-1', () => finish.promise);
  await Promise.all(['old-0', 'new-a', 'new-b'].map(key => store.update(key, window => ++window.requests)));
  const saved = await read();
  finish.resolve();
  await slow;
  assert.equal(Object.keys(saved).length, 512);
  assert.equal(saved['old-1'].requests, 1);
  assert.equal(saved['old-2'], undefined);
  assert.equal(saved['old-3'], undefined);
  assert.equal(saved['old-0'].requests, 1);
  assert.equal(saved['new-a'].requests, 1);
  assert.equal(saved['new-b'].requests, 1);
});
