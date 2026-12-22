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
  const usage = provider ? { [MARKER]: { provider } } : {};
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
    await delay(25);
  }
  assert.fail('Expected asynchronous summary state was never reached');
}

test('groups fold long handoffs locally by default and persist only the selected route', async () => {
  const ctx = context('local-group');
  ctx.options.backupModel = '';
  const before = summaries.length;
  const request = await group(ctx);
  const patch = request[MARKER].patches.chosen;
  assert.equal(patch.compact.local, true);
  assert.ok(patch.requests < ctx.options.roundLimit);
  await delivered(ctx, request);
  const next = await group(ctx);
  assert.equal(next[MARKER].patches.chosen.session, patch.session);
  assert.equal(next[MARKER].patches.chosen.requests, patch.requests + 1);
  assert.equal(summaries.length, before);
});

const nearLimit = version => history(version).slice(0, -2);

test('intermittently missing group usage cannot reset the safety counter', async () => {
  const ctx = context('missing-reports');
  ctx.options.backupModel = '';
  const sessions = [];
  const counts = [];
  for (let round = 1; round <= 27; round++) {
    const request = await group(ctx, history().slice(0, 1));
    const patch = request[MARKER].patches.chosen;
    sessions.push(patch.session);
    counts.push(patch.requests);
    if (round % 2 === 0 && round <= 12) await delivered(ctx, request);
  }
  assert.equal(new Set(sessions.slice(0, 12)).size, 1);
  assert.notEqual(sessions[11], sessions[12]);
  assert.equal(new Set(sessions.slice(12, 24)).size, 1);
  assert.notEqual(sessions[23], sessions[24]);
  assert.deepEqual(counts, sessions.map((_, i) => i % 12 + 1));
});

test('confirmed turns on another protected member do not consume this member’s budget', async () => {
  const ctx = context('two-confirmed-members');
  ctx.options.providers.push('second');
  ctx.options.backupModel = '';
  for (let i = 0; i < 20; i++) {
    const provider = i % 2 ? 'second' : 'chosen';
    const request = await group(ctx, history().slice(0, 1));
    assert.equal(request[MARKER].patches[provider].requests, Math.floor(i / 2) + 1);
    await delivered(ctx, request, provider);
  }
});

test('parallel responses settle only their own reservations in either completion order', async () => {
  for (const reverse of [false, true]) {
    const ctx = context('parallel-members-' + reverse);
    ctx.options.providers.push('second');
    ctx.options.backupModel = '';
    const fixed = history().slice(0, 1);
    const batch = await Promise.all(Array.from({ length: 10 }, () => group(ctx, fixed)));
    const first = batch[0][MARKER].patches;
    const pairs = batch.map((request, i) => [request, i === 9 ? 'second' : 'chosen']);
    for (const [request, id] of reverse ? pairs.reverse() : pairs) await delivered(ctx, request, id);
    const next = (await group(ctx, fixed))[MARKER].patches;
    assert.equal(next.chosen.requests, 10);
    assert.equal(next.second.requests, 2);
    assert.equal(next.second.session, first.second.session);
  }
});

test('a reservation at rollover leaves the previous confirmed window available to its owner', async () => {
  const ctx = context('unused-rollover');
  ctx.options.providers.push('second');
  ctx.options.backupModel = '';
  const fixed = history().slice(0, 1);
  let confirmed;
  for (let i = 0; i < 12; i++) {
    confirmed = await group(ctx, fixed);
    await delivered(ctx, confirmed);
  }
  const skipped = await group(ctx, fixed);
  await delivered(ctx, skipped, 'second');
  const { key, patches } = confirmed[MARKER];
  assert.equal((await stateOf(key)).upstreamSession, patches.chosen.session);
  const actual = await group(ctx, fixed);
  assert.equal(actual[MARKER].patches.chosen.requests, 1);
  await delivered(ctx, actual);
  assert.equal((await stateOf(key)).upstreamSession, actual[MARKER].patches.chosen.session);
});

test('group continuations with no visible replies preserve the previous response and skip summary jobs', async () => {
  const ctx = context('server-held-history');
  Object.assign(ctx.options, { roundLimit: 2, fallbackAt: 3 });
  const start = summaries.length;
  const input = Array.from({ length: 13 }, () => ({ role: 'user', content: 'Continue' }));
  for (let i = 0; i < 3; i++) {
    const body = { model: 'group/work', previous_response_id: 'prev', input };
    const request = await hooks.onRequest(body, ctx);
    assert.equal(request[MARKER].patches.chosen.compact, undefined);
    await delivered(ctx, request);
  }
  assert.equal(summaries.length, start);
});

test('pending group summaries never delay the local fallback or restore a retired session', async () => {
  const ctx = context('pending-group');
  const start = summaries.length;
  const first = await group(ctx, nearLimit());
  const late = await group(ctx, nearLimit());
  await delivered(ctx, first);
  const task = await until(() => summaries[start]);
  const pending = await group(ctx);
  assert.equal(pending[MARKER].patches.chosen.compact.local, true);
  assert.equal(pending[MARKER].hold, undefined);
  await delivered(ctx, pending, null);
  const key = first[MARKER].key;
  assert.equal((await stateOf(key)).compact, undefined);
  const accepted = await group(ctx);
  await delivered(ctx, accepted);
  task.finish();
  await delivered(ctx, late);
  const state = await stateOf(key);
  assert.equal(state.compact.local, true);
  assert.equal(state.upstreamSession, accepted[MARKER].patches.chosen.session);
  assert.ok(state.requests < ctx.options.roundLimit);
  assert.equal(summaries.length, start + 1);
});

test('rewritten group history replaces a pending job, preserving only the new result', async () => {
  const ctx = context('changed-group');
  const start = summaries.length;
  const first = await group(ctx, nearLimit());
  await delivered(ctx, first);
  const oldTask = await until(() => summaries[start]);
  const fresh = await group(ctx, history('changed'));
  await delivered(ctx, fresh);
  oldTask.fail();
  const key = first[MARKER].key;
  const current = await stateOf(key);
  assert.equal(current.compact.local, true);
  assert.equal(current.failures, undefined);
  const replacement = await group(ctx, nearLimit('another'));
  const patch = replacement[MARKER].patches.chosen;
  assert.equal(patch.compact, undefined);
  assert.notEqual(patch.session, current.upstreamSession);
  assert.equal(patch.requests, 12);
  await delivered(ctx, replacement);
  (await until(() => summaries[start + 1])).finish('Changed summary');
  await until(async () => (await stateOf(key)).compact?.text === 'Changed summary');
  assert.equal(summaries.length, start + 2);
});

test('group response accounting reuses the matched summary without reserializing old tool output', async () => {
  const ctx = context('summary-validation');
  const start = summaries.length;
  const input = nearLimit();
  const first = await group(ctx, input);
  await delivered(ctx, first);
  (await until(() => summaries[start])).finish();
  const key = first[MARKER].key;
  await until(async () => (await stateOf(key)).compact?.text === 'Saved task');
  const request = await group(ctx, input);
  assert.equal(request[MARKER].patches.chosen.compact.text, 'Saved task');
  Object.defineProperty(input[2], 'toJSON', { value() { assert.fail('previously matched history was serialized again'); } });
  await delivered(ctx, request);
  const state = await stateOf(key);
  assert.equal(state.compact.text, 'Saved task');
  assert.equal(state.requests, request[MARKER].patches.chosen.requests);
});

test('a rejected direct summary folds immediately and revised history gets its own summary', async () => {
  const ctx = context('changed-direct');
  const start = summaries.length;
  const forward = direct(ctx);
  (await until(() => summaries[start])).fail();
  const first = await forward;
  const patch = first[MARKER].patches.chosen;
  assert.equal(patch.compact.local, true);
  const retry = await direct(ctx);
  assert.equal(retry[MARKER].patches.chosen.session, patch.session);
  assert.equal(summaries.length, start + 1);
  const revised = direct(ctx, history('changed'));
  (await until(() => summaries[start + 1])).finish('Replacement summary');
  const result = await revised;
  assert.equal(result[MARKER].patches.chosen.compact.text, 'Replacement summary');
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
