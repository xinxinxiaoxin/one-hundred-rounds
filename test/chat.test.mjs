import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as guard from '../guard.middleware.js';
import { MARKER, handles, optionsOf, historyReplies, windowIdentity } from '../lib/policy.js';
import { prefixCut, summarize } from '../lib/compact.mjs';

process.env.XDG_CONFIG_HOME = await mkdtemp(join(tmpdir(), 'round-guard-chat-'));
const hooks = await import('../counter.hooks.js');
const originalFetch = globalThis.fetch;
const summaries = [];
globalThis.fetch = async (url, init) => {
  if (url.endsWith('/v1/models')) return Response.json({ data: [{ id: 'selected/model', context_window: 200000 }] });
  summaries.push(JSON.parse(init.body));
  return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'Saved chat progress.' }] }] });
};
after(() => { globalThis.fetch = originalFetch; });

const options = optionsOf({ providers: ['selected'] });
const context = session => ({ protocol: 'chat', agent: 'antigravity', session, options: { ...options, gatewayTimeoutMs: 1000 } });
function history(turns) {
  const messages = [{ role: 'system', content: 'Keep the project constraints.' }, { role: 'user', content: 'Complete the task.' }];
  for (let i = 0; i < turns; i++) {
    messages.push({ role: 'assistant', content: null, tool_calls: [0, 1].map(n => ({ id: `call-${i}-${n}`, type: 'function', function: { name: 'read_file', arguments: '{}' } })) });
    for (let n = 0; n < 2; n++) messages.push({ role: 'tool', tool_call_id: `call-${i}-${n}`, content: `Read ${i}-${n}` });
  }
  return messages;
}
function route(marked, ctx, provider = 'selected') {
  const body = structuredClone(marked);
  const mw = { ...ctx, state: {}, provider: { id: provider, model: 'model' }, status: 200 };
  guard.onRequest(body, mw);
  guard.onProvider(body, mw);
  return { body, mw };
}

test('Chat protection follows selection and counts parallel tools once', () => {
  assert.equal(handles({ model: 'selected/model' }, context('selected'), options), true);
  assert.equal(handles({ model: 'untouched/model' }, context('untouched'), options), false);
  assert.equal(handles({ model: 'group/work' }, context('group'), options), true);
  assert.equal(handles({ model: 'selected/model' }, context('off'), optionsOf({ providers: ['selected'], enabled: false })), false);
  assert.equal(historyReplies({ messages: history(96) }, 'chat'), 96);
});

test('Chat summary retains system instructions and complete tool exchanges', async () => {
  const messages = history(99);
  messages.push({ role: 'user', content: 'Continue the task.' });
  const cut = prefixCut(messages);
  assert.equal(messages[cut].role, 'assistant');
  const ctx = context('tools');
  const marked = await hooks.onRequest({ model: 'selected/model', messages, stream: true, user: 'stable-user', stream_options: { include_usage: false } }, ctx);
  const { body } = route(marked, ctx);
  assert.equal(body.messages[0].role, 'system');
  assert.equal(body.messages[1].content, 'Complete the task.');
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].model, 'selected/model');
  assert.ok(summaries[0].input[0].content[0].text.includes('Read 0-0'));
  assert.ok(historyReplies(body, 'chat') < 95);
  assert.ok(JSON.stringify(body.messages).includes('Read 0-0'));
  assert.equal(body.messages.at(-1).content, 'Continue the task.');
  const ids = new Set(body.messages.flatMap(m => (m.tool_calls || []).map(c => c.id)));
  assert.ok(body.messages.filter(m => m.role === 'tool').every(m => ids.has(m.tool_call_id)));
  assert.equal(body.stream_options.include_usage, true);
  assert.equal(body.user, 'stable-user');
  assert.ok(body.prompt_cache_key);
  const before = summaries.length;
  const retry = route(await hooks.onRequest({ model: 'selected/model', messages, user: 'stable-user' }, ctx), ctx).body;
  assert.equal(retry.prompt_cache_key, body.prompt_cache_key);
  assert.equal(summaries.length, before);
  const deselected = { ...ctx, options: { ...ctx.options, providers: [] } };
  assert.equal(await hooks.onRequest({ model: 'selected/model', messages }, deselected), undefined);
});

test('Chat usage signals work in unnamed SSE chunks and JSON without altering completion tokens', async () => {
  const ctx = context('signal');
  const marked = await hooks.onRequest({ model: 'selected/model', messages: history(94) }, ctx);
  assert.equal(guard.events, undefined, 'Chat chunks have no event name');
  for (const stream of [false, true]) {
    const { mw } = route(marked, ctx);
    const reply = { choices: [], usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } };
    const result = stream ? guard.onEvent(reply, mw) : guard.onResponse(reply, mw);
    assert.equal(result.usage.prompt_tokens, 200001);
    assert.equal(result.usage.total_tokens, 200006);
    assert.equal(result.usage.completion_tokens, 5);
    assert.equal(marked[MARKER].patches.selected.requests, 95);
    assert.equal(result.usage[MARKER], undefined);
    const delta = { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{' } }] } }] };
    const original = structuredClone(delta);
    assert.equal(guard.onEvent(delta, mw), undefined);
    assert.deepEqual(delta, original);
    const { mw: untouched } = route(marked, ctx, 'untouched');
    const plain = { usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } };
    guard.onEvent(plain, untouched);
    assert.equal(plain.usage.total_tokens, 105);
  }
});

test('Chat conversation and child session IDs retain separate counts', async () => {
  const body = { model: 'selected/model', messages: history(2) };
  const parent = context('parent');
  const child = context('child');
  assert.notEqual(windowIdentity(body, parent), windowIdentity(body, child));
  assert.notEqual(windowIdentity({ ...body, user: 'a' }, parent), windowIdentity({ ...body, user: 'b' }, parent));
  const first = await hooks.onRequest(body, parent);
  const branch = await hooks.onRequest(body, child);
  const next = await hooks.onRequest(body, parent);
  assert.notEqual(first[MARKER].patches.selected.session, branch[MARKER].patches.selected.session);
  assert.equal(first[MARKER].requests, branch[MARKER].requests);
  assert.equal(next[MARKER].requests, first[MARKER].requests + 1);
});

test('Chat images reach the summary model as image inputs', async () => {
  const messages = history(15);
  messages[1].content = [{ type: 'text', text: 'Read this image.' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==', detail: 'low' } }];
  await summarize({ body: { messages }, protocol: 'chat', model: 'selected/model', signal: AbortSignal.timeout(1000) });
  const parts = summaries.at(-1).input[0].content;
  assert.deepEqual(parts[1], { type: 'input_image', image_url: 'data:image/png;base64,AA==', detail: 'low' });
  assert.ok(!parts[0].text.includes('base64'));
});

test('Chat session-limit errors use the context error code while rate limits pass through', () => {
  const ctx = { protocol: 'chat', state: { active: true }, status: 400 };
  const reply = { error: { message: 'This session has reached the limit of 100 requests.', code: 'session_limit' } };
  guard.onResponse(reply, ctx);
  assert.equal(reply.error.code, 'context_length_exceeded');
  const limited = { error: { message: '100 requests per minute', code: 'rate_limit_exceeded' } };
  const original = structuredClone(limited);
  guard.onEvent(limited, { ...ctx, status: 429 });
  assert.deepEqual(limited, original);
});
