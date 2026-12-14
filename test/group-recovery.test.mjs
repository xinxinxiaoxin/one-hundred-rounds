import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { MARKER } from '../lib/policy.js';

const folder = await mkdtemp(join(tmpdir(), 'round-guard-group-'));
process.env.XDG_CONFIG_HOME = folder;
const hooks = await import('../counter.hooks.js');
const originalFetch = globalThis.fetch;
const summaries = [];
let delayCatalog = false;
globalThis.fetch = async (url, init) => {
  if (url.endsWith('/v1/models')) {
    if (delayCatalog) await delay(1000, undefined, { signal: init.signal });
    return Response.json({ data: ['group/work', 'chosen/model'].map(id => ({ id, context_window: 100000 })) });
  }
  const body = JSON.parse(init.body);
  return new Promise(resolve => summaries.push({
    body,
    finish: (text = 'Saved task') => resolve(Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text }] }] })),
    fail: () => resolve(Response.json({ error: { message: 'unavailable' } }, { status: 503 })),
  }));
};
after(() => { globalThis.fetch = originalFetch; });

function history(version = 'a') {
  const items = [{ role: 'user', content: 'Task' }];
  for (let i = 0; i < 12; i++) items.push({ role: 'assistant', content: `${version}${i}` }, { role: 'user', content: 'Continue' });
  return items;
}

const context = session => ({ protocol: 'responses', session, options: { providers: ['chosen'], backupModel: 'backup/model', roundLimit: 11, fallbackAt: 13, gatewayTimeoutMs: 1000 } });
const group = (ctx, input = history()) => hooks.onRequest({ model: 'group/work', input }, ctx);
const direct = (ctx, input = history()) => hooks.onRequest({ model: 'chosen/model', input }, ctx);
function delivered(ctx, request, provider = 'chosen') {
  const mark = request[MARKER];
  const usage = provider ? { [MARKER]: { provider, model: `${provider}/model`, requests: mark.patches[provider]?.requests || mark.requests } } : {};
  return hooks.onResponse({ usage }, { ...ctx, request, success: true });
}
async function stateOf(key) {
  const state = JSON.parse(await readFile(join(folder, 'magpie', 'round-guard', 'state.json'), 'utf8'));
  return state.windows[key].providers.chosen;
}
async function until(read) {
  for (let i = 0; i < 200; i++) {
    const result = await read();
    if (result) return result;
    await delay(5);
  }
  assert.fail('Expected asynchronous summary state was never reached');
}

test('groups fold long handoffs locally by default and persist only the selected route', async () => {
  const ctx = context('local-group');
  ctx.options.backupModel = '';
  const before = summaries.length;
  const request = await group(ctx);
  const patch = request[MARKER].patches.chosen;
  assert.ok(patch.compacted);
  assert.ok(patch.requests < ctx.options.roundLimit);
  await delivered(ctx, request);
  const next = await group(ctx);
  assert.equal(next[MARKER].patches.chosen.session, patch.session);
  assert.equal(next[MARKER].patches.chosen.requests, patch.requests + 1);
  assert.equal(summaries.length, before);
});

test('a pending group summary leaves other routes available, and old responses cannot restore the previous count', async () => {
  const ctx = context('pending-group');
  const start = summaries.length;
  const first = await group(ctx);
  const inFlight = await group(ctx);
  const concurrent = await group(ctx);
  await Promise.all([delivered(ctx, first), delivered(ctx, concurrent)]);
  const task = await until(() => summaries[start]);
  assert.equal(summaries.length, start + 1);
  const pending = await group({ ...ctx, options: { ...ctx.options, gatewayTimeoutMs: 100 } });
  task.finish();
  assert.equal(pending[MARKER]?.hold, undefined);
  await delivered(ctx, pending, null);
  const key = first[MARKER].key;
  await until(async () => (await group(ctx))[MARKER].patches.chosen?.compacted);
  await delivered(ctx, inFlight);
  assert.ok((await stateOf(key)).requests < ctx.options.roundLimit);
  assert.equal(summaries.length, start + 1);
});

test('a selected group member with rewritten history replaces pending work and ignores its late failure', async () => {
  const ctx = context('changed-group');
  const start = summaries.length;
  const first = await group(ctx);
  const late = await group(ctx);
  await delivered(ctx, first);
  const oldTask = await until(() => summaries[start]);
  const fresh = await group(ctx, history('changed'));
  assert.equal(fresh[MARKER]?.hold, undefined);
  await delivered(ctx, fresh);
  const newTask = await until(() => summaries[start + 1]);
  await delivered(ctx, late);
  oldTask.fail();
  newTask.finish('Changed summary');
  await until(async () => (await group(ctx, history('changed')))[MARKER].patches.chosen?.compacted);
  const state = await stateOf(first[MARKER].key);
  assert.equal(state.compact.text, 'Changed summary');
  assert.equal(state.failures, undefined);
  assert.equal(summaries.length, start + 2);
  const changedAgain = await group(ctx, history('another'));
  const patch = changedAgain[MARKER].patches.chosen;
  assert.equal(patch.items, undefined);
  assert.notEqual(patch.session, state.upstreamSession);
  assert.equal(patch.requests, 13);
  await delivered(ctx, changedAgain);
  const replaced = await stateOf(first[MARKER].key);
  assert.equal(replaced.compact, undefined);
  assert.equal(replaced.upstreamSession, patch.session);
  assert.equal(replaced.requests, patch.requests);
});

test('group response accounting reuses the matched summary without reserializing old tool output', async () => {
  const ctx = context('summary-validation');
  const start = summaries.length;
  const input = history();
  const first = await group(ctx, input);
  await delivered(ctx, first);
  (await until(() => summaries[start])).finish();
  await until(async () => (await group(ctx, input))[MARKER].patches.chosen.compacted);
  const request = await group(ctx, input);
  assert.equal(request[MARKER].patches.chosen.compacted, true);
  Object.defineProperty(input[2], 'toJSON', { value() { assert.fail('previously matched history was serialized again'); } });
  await delivered(ctx, request);
  const state = await stateOf(first[MARKER].key);
  assert.equal(state.compact.text, 'Saved task');
  assert.equal(state.requests, request[MARKER].patches.chosen.requests);
});

test('held direct requests preserve counts and a retry with revised history gets its own summary', async () => {
  const ctx = context('changed-direct');
  const start = summaries.length;
  const short = { ...ctx, options: { ...ctx.options, gatewayTimeoutMs: 100 } };
  const held = await direct(short);
  assert.equal(held[MARKER].hold.status, 503);
  const previous = await until(() => summaries[start]);
  const retry = await direct(short);
  assert.equal(retry[MARKER].hold.status, 503);
  const native = await direct({ ...ctx, path: '/v1/responses/compact' });
  assert.equal(native[MARKER].patches.chosen.requests, 12);
  previous.finish('Original summary');
  const forward = direct(ctx, history('changed'));
  const fresh = await until(() => summaries[start + 1]);
  fresh.finish('Replacement summary');
  const result = await forward;
  assert.match(result[MARKER].patches.chosen.items[0].content, /Replacement summary/);
  assert.equal(summaries.length, start + 2);
});

test('a slow model catalog still forwards the direct request with the fallback context signal', async () => {
  const ctx = context('slow-catalog');
  ctx.options.gatewayTimeoutMs = 300;
  delayCatalog = true;
  try {
    const marked = await hooks.onRequest({ model: 'chosen/unlisted', input: history().slice(0, -4) }, ctx);
    assert.equal(marked[MARKER]?.hold, undefined);
    assert.equal(marked[MARKER].requests, 11);
    assert.equal(marked[MARKER].context, 0);
  } finally { delayCatalog = false; }
});
