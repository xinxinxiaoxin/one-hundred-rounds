import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CODEX_COMPACT, MARKER } from '../lib/policy.js';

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
    body, headers: init.headers,
    finish: (text = 'Saved task') => resolve(Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text }] }] })),
    fail: () => resolve(Response.json({ error: { message: 'unavailable' } }, { status: 503 })),
  }));
};
after(() => { globalThis.fetch = originalFetch; });

function history(replies = 99, version = 'a') {
  const items = [{ role: 'user', content: 'Task' }];
  for (let i = 0; i < replies; i++) items.push({ role: 'assistant', content: `${version}${i}` }, { role: 'user', content: 'Continue' });
  return items;
}

const context = session => ({ protocol: 'responses', session, options: { providers: ['chosen'], backupModel: 'backup/model', fallbackAt: 97, gatewayTimeoutMs: 1000 } });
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

test('groups keep the original window through 99 and fold at 100 even with a legacy setting', async () => {
  const ctx = context('local-group');
  ctx.options.backupModel = '';
  const before = summaries.length;
  let session;
  for (let round = 95; round <= 99; round++) {
    const request = await group(ctx, history(round - 1));
    const patch = request[MARKER].patches.chosen;
    session ??= patch.session;
    assert.equal(request[MARKER].roundLimit, 95);
    assert.equal(patch.requests, round);
    assert.equal(patch.session, session);
    assert.equal(patch.compact, undefined);
    await delivered(ctx, request);
  }
  const request = await group(ctx);
  const patch = request[MARKER].patches.chosen;
  assert.notEqual(patch.session, session);
  assert.equal(patch.compact.local, true);
  assert.ok(patch.requests < 95);
  await delivered(ctx, request);
  const next = await group(ctx);
  assert.equal(next[MARKER].patches.chosen.session, patch.session);
  assert.equal(next[MARKER].patches.chosen.requests, patch.requests + 1);
  assert.equal(summaries.length, before);
});

test('intermittently missing group usage cannot reset the safety counter', async () => {
  const ctx = context('missing-reports');
  ctx.options.backupModel = '';
  ctx.options.fallbackAt = 13;
  const fixed = history(0);
  let session;
  for (let round = 1; round <= 199; round++) {
    const request = await group(ctx, fixed);
    const patch = request[MARKER].patches.chosen;
    assert.equal(patch.requests, (round - 1) % 99 + 1);
    if (session) assert.equal(patch.session !== session, round === 100 || round === 199);
    session = patch.session;
    if (round % 2 === 0 && round < 100) await delivered(ctx, request);
  }
});

test('a handoff at request 99 counts an unreported attempt before retrying the same history', async () => {
  const ctx = context('late-handoff');
  ctx.options.backupModel = '';
  const inherited = history(98);
  const first = (await group(ctx, inherited))[MARKER].patches.chosen;
  assert.equal(first.requests, 99);
  assert.equal(first.compact, undefined);
  const next = (await group(ctx, inherited))[MARKER].patches.chosen;
  assert.notEqual(next.session, first.session);
  assert.equal(next.compact.trigger, 'round-100');
});

test('a member that rejects a request releases its peers’ reservations', async () => {
  const ctx = context('rejected-member');
  ctx.options.providers.push('second');
  ctx.options.backupModel = '';
  const at98 = await group(ctx, history(97));
  const earlier = at98[MARKER].patches.second;
  assert.equal(earlier.requests, 98);
  await delivered(ctx, at98, 'second');
  const body = await group(ctx, history(97));
  const reply = { error: { message: 'This session has reached the limit of 100 requests.' }, usage: { [MARKER]: { provider: 'chosen' } } };
  await hooks.onResponse(reply, { ...ctx, request: body, success: false });
  const retry = (await group(ctx, history(97)))[MARKER].patches;
  assert.equal(retry.chosen.compact.trigger, 'provider-limit');
  assert.equal(retry.second.requests, 99);
  assert.equal(retry.second.session, earlier.session);
  assert.equal(retry.second.compact, undefined);
});

test('a confirmed peer releases its reservation even when a previous report was lost', async () => {
  const ctx = context('partial-reports');
  ctx.options.providers.push('second');
  ctx.options.backupModel = '';
  const fixed = history(97);
  const first = await group(ctx, fixed);
  await delivered(ctx, first, null);
  await delivered(ctx, await group(ctx, fixed), 'second');
  const next = (await group(ctx, fixed))[MARKER].patches;
  assert.equal(next.chosen.requests, 99);
  assert.equal(next.chosen.session, first[MARKER].patches.chosen.session);
  assert.equal(next.chosen.compact, undefined);
  assert.equal(next.second.compact.trigger, 'round-100');
});

test('Messages history growth absorbs an unreported reservation before request 100', async () => {
  const ctx = { ...context('messages-missing-report'), protocol: 'anthropic' };
  ctx.options.backupModel = '';
  const messages = replies => ({ model: 'group/work', messages: history(replies) });
  const first = await hooks.onRequest(messages(96), ctx);
  assert.equal(first[MARKER].patches.chosen.requests, 97);
  await hooks.onResponse({ usage: {} }, { ...ctx, request: first, success: true });

  const second = await hooks.onRequest(messages(97), ctx);
  assert.equal(second[MARKER].patches.chosen.requests, 98);
  await delivered(ctx, second);

  const third = await hooks.onRequest(messages(98), ctx);
  assert.equal(third[MARKER].patches.chosen.requests, 99);
  assert.equal(third[MARKER].patches.chosen.compact, undefined);
  await delivered(ctx, third);

  const fourth = await hooks.onRequest(messages(99), ctx);
  assert.equal(fourth[MARKER].patches.chosen.compact.trigger, 'round-100');
});

test('confirmed turns on another protected member do not consume this member’s budget', async () => {
  const ctx = context('two-confirmed-members');
  ctx.options.providers.push('second');
  ctx.options.backupModel = '';
  for (let i = 0; i < 20; i++) {
    const provider = i % 2 ? 'second' : 'chosen';
    const request = await group(ctx, history(0));
    assert.equal(request[MARKER].patches[provider].requests, Math.floor(i / 2) + 1);
    await delivered(ctx, request, provider);
  }
});

test('parallel responses settle only their own reservations in either completion order', async () => {
  for (const reverse of [false, true]) {
    const ctx = context('parallel-members-' + reverse);
    ctx.options.providers.push('second');
    ctx.options.backupModel = '';
    const fixed = history(0);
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
  const fixed = history(0);
  const confirmed = await group(ctx, history(98));
  await delivered(ctx, confirmed);
  const skipped = await group(ctx, fixed);
  assert.equal(skipped[MARKER].patches.second.requests, 1);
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
  for (let i = 0; i < 100; i++) {
    const body = { model: 'group/work', previous_response_id: 'prev', input };
    const request = await hooks.onRequest(body, ctx);
    assert.equal(request[MARKER].patches.chosen.compact, undefined);
    assert.equal(request[MARKER].patches.chosen.requests, i === 99 ? 1 : i + 1);
    assert.equal(request.previous_response_id, 'prev');
    await delivered(ctx, request);
  }
  assert.equal(summaries.length, start);
});

function confirmWorker(ctx, request) {
  return hooks.onResponse({ usage: { [MARKER]: { provider: 'chosen', model: 'model' } } }, { ...ctx, request, success: true });
}

test('a concurrent group rollover schedules one handoff even if its second attempt finishes first', async () => {
  const ctx = context('parallel-handoff');
  Object.assign(ctx.options, { localProviders: ['chosen'], localAt: 92 });
  const start = summaries.length;
  const [first, second] = await Promise.all([group(ctx, history(91)), group(ctx, history(91))]);
  await confirmWorker(ctx, second);
  await confirmWorker(ctx, first);
  const task = await until(() => summaries[start]);
  task.finish('<handoff>Worker has completed the build.</handoff>');
  await until(async () => (await stateOf(first[MARKER].key)).compact?.text);
  const next = await group(ctx, history(92));
  assert.match(next[MARKER].patches.chosen.compact.text, /completed the build/);
  assert.equal(summaries.length, start + 1);
});

test('a late group handoff and a new large tool result use the same summary call', async () => {
  const ctx = context('late-then-over');
  Object.assign(ctx.options, { localProviders: ['chosen'], localAt: 8, localContextK: 10 });
  const start = summaries.length;
  const previous = await group(ctx, history(6));
  await confirmWorker(ctx, previous);
  const task = await until(() => summaries[start]);
  const input = history(7);
  input.push({ type: 'function_call', call_id: 'run', name: 'test', arguments: '{}' },
    { type: 'function_call_output', call_id: 'run', output: ' log'.repeat(20000) });
  const over = await group(ctx, input);
  const patch = over[MARKER].patches.chosen;
  assert.equal(patch.compact.trigger, 'context-10k');
  assert.equal(patch.compact.text, undefined);
  await confirmWorker(ctx, over);
  task.finish('<handoff>Keep build 17.</handoff>');
  await until(async () => summaries.length > start + 1 || (await stateOf(previous[MARKER].key)).compact?.text);
  assert.equal(summaries.length, start + 1);
  const next = (await group(ctx, input))[MARKER].patches.chosen;
  assert.equal(next.session, patch.session);
  assert.match(next.compact.text, /build 17/);
  assert.equal(next.compact.textLimit, patch.compact.textLimit);
});

test('group context pressure preserves the prepared handoff both at rollover and later', async () => {
  for (const atRollover of [false, true]) {
    const ctx = context('combined-' + atRollover);
    Object.assign(ctx.options, { localProviders: ['chosen'], localAt: 8, localContextK: 10 });
    const start = summaries.length;
    const earlier = await group(ctx, history(6));
    const key = earlier[MARKER].key;
    await confirmWorker(ctx, earlier);
    (await until(() => summaries[start])).finish('<handoff>Previous decision: use build 17.</handoff>');
    await until(async () => (await stateOf(key)).ready?.text);
    if (!atRollover) await confirmWorker(ctx, await group(ctx, history(7)));
    const input = history(atRollover ? 7 : 8);
    input.at(-2).content = ' log'.repeat(20000);
    const over = await group(ctx, input);
    const compact = over[MARKER].patches.chosen.compact;
    assert.equal(compact.trigger, 'context-10k');
    await confirmWorker(ctx, over);
    if (atRollover) {
      assert.match(compact.text, /build 17/);
      assert.equal(summaries.length, start + 1);
    } else {
      const second = await until(() => summaries[start + 1]);
      assert.match(second.body.input[0].content[0].text, /build 17/);
      second.finish('<handoff>Build 17 tested.</handoff>');
      await until(async () => (await stateOf(key)).compact?.text);
    }
    const next = await group(ctx, input);
    assert.match(next[MARKER].patches.chosen.compact.text, /build 17/i);
    assert.equal(next[MARKER].patches.chosen.session, over[MARKER].patches.chosen.session);
  }
});

test('a pending confirmed model can finish a group handoff after rollover without another call', async () => {
  const ctx = context('current-group');
  ctx.state = {};
  ctx.headers = new Headers({ 'user-agent': 'current-worker/2.0' });
  Object.assign(ctx.options, { localProviders: ['chosen'], localAt: 92 });
  const start = summaries.length;
  const confirm = request => hooks.onResponse({ usage: { [MARKER]: { provider: 'chosen', model: 'worker' } } }, { ...ctx, request, success: true });
  const earlier = await group(ctx, history(90));
  delete ctx.headers;
  await confirm(earlier);
  const task = await until(() => summaries[start]);
  assert.equal(task.headers['user-agent'], 'current-worker/2.0');
  assert.equal(task.body.model, 'chosen/worker');
  const rollover = await group(ctx, history(91));
  const { key, patches } = rollover[MARKER];
  assert.equal(patches.chosen.compact.local, true);
  assert.equal(patches.chosen.compact.text, undefined);
  await confirm(rollover);
  task.finish('<handoff>Verified the app. Report results to the parent.</handoff>');
  await until(async () => (await stateOf(key)).compact?.text);
  const continued = await group(ctx, history(92));
  const next = continued[MARKER].patches.chosen;
  assert.match(next.compact.text, /Report results/);
  assert.equal(next.session, patches.chosen.session);
  assert.equal(next.requests, patches.chosen.requests + 1);
  assert.equal(summaries.length, start + 1);
});

test('pending group summaries never delay the local fallback or restore a retired session', async () => {
  const ctx = context('pending-group');
  const start = summaries.length;
  const first = await group(ctx, history(98));
  const late = await group(ctx, history(98));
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
  assert.ok(state.requests < 95);
  assert.equal(summaries.length, start + 1);
});

test('rewritten group history replaces a pending job, preserving only the new result', async () => {
  const ctx = context('changed-group');
  const start = summaries.length;
  const first = await group(ctx, history(98));
  await delivered(ctx, first);
  const oldTask = await until(() => summaries[start]);
  const fresh = await group(ctx, history(99, 'changed'));
  await delivered(ctx, fresh);
  oldTask.fail();
  const key = first[MARKER].key;
  const current = await stateOf(key);
  assert.equal(current.compact.local, true);
  assert.equal(current.failures, undefined);
  const replacement = await group(ctx, history(98, 'another'));
  const patch = replacement[MARKER].patches.chosen;
  assert.equal(patch.compact, undefined);
  assert.notEqual(patch.session, current.upstreamSession);
  assert.equal(patch.requests, 99);
  await delivered(ctx, replacement);
  (await until(() => summaries[start + 1])).finish('Changed summary');
  await until(async () => (await stateOf(key)).ready?.text === 'Changed summary');
  assert.equal(summaries.length, start + 2);
});

test('a summary prepared after 99 leaves native compaction intact and is reused at 100', async () => {
  const ctx = context('summary-validation');
  const start = summaries.length;
  const earlier = await group(ctx, history(97));
  await delivered(ctx, earlier);
  const first = await group(ctx, history(98));
  assert.equal(summaries.length, start);
  await delivered(ctx, first);
  (await until(() => summaries[start])).finish();
  const key = first[MARKER].key;
  await until(async () => (await stateOf(key)).ready?.text === 'Saved task');
  const input = history();
  const native = await group(ctx, [...input, { role: 'user', content: CODEX_COMPACT }]);
  assert.equal(native[MARKER].native, true);
  assert.equal(native[MARKER].patches.chosen.compact, undefined);
  assert.equal(native[MARKER].patches.chosen.session, first[MARKER].patches.chosen.session);
  const request = await group(ctx, input);
  assert.equal(request[MARKER].patches.chosen.compact.text, 'Saved task');
  Object.defineProperty(input[2], 'toJSON', { value() { assert.fail('previously matched history was serialized again'); } });
  await delivered(ctx, request);
  const state = await stateOf(key);
  assert.equal(state.compact.text, 'Saved task');
  assert.equal(state.requests, request[MARKER].patches.chosen.requests);
});

test('groups prepare a backup just before the configured fallback and discard it if that round changes', async () => {
  for (const changed of [false, true]) {
    const ctx = context('custom-summary-' + changed);
    Object.assign(ctx.options, { timingVersion: 1, roundLimit: 8, fallbackAt: 10 });
    const start = summaries.length;
    await delivered(ctx, await group(ctx, history(7)));
    assert.equal(summaries.length, start);
    const ninth = await group(ctx, history(8));
    await delivered(ctx, ninth);
    (await until(() => summaries[start])).finish();
    await until(async () => (await stateOf(ninth[MARKER].key)).ready);
    if (changed) ctx.options.fallbackAt = 15;
    const next = await group(ctx, history(ctx.options.fallbackAt - 1));
    const patch = next[MARKER].patches.chosen;
    assert.equal(patch.compact.trigger, changed ? 'round-15' : 'round-10');
    if (changed) assert.equal(patch.compact.local, true);
    else assert.equal(patch.compact.text, 'Saved task');
    assert.ok(patch.requests < ctx.options.roundLimit);
  }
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
  const revised = direct(ctx, history(99, 'changed'));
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
    const marked = await hooks.onRequest({ model: 'chosen/unlisted', input: history(94) }, ctx);
    assert.equal(marked[MARKER]?.hold, undefined);
    assert.equal(marked[MARKER].requests, 95);
    assert.equal(marked[MARKER].context, 0);
  } finally { delayCatalog = false; }
});
