import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { MARKER, CODEX_COMPACT, compacting, historyReplies, windowIdentity, hookWaitMs } from '../lib/policy.js';
import * as middleware from '../guard.middleware.js';
import { modelContext, summaryPrefix, matchesSummary } from '../lib/compact.mjs';
import { detectRejection } from '../lib/limit.mjs';
import { recentClientAgents, summaryUA } from '../lib/user-agent.mjs';
import { contextTokens } from '../lib/context.js';
import { contextFold, countText } from '../lib/tokens.mjs';
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import { loadCounter } from '../lib/o200k.mjs';

test('the packed counter matches ordinary o200k text, merge ties and UTF-8 chunk boundaries', () => {
  const reference = text => countTokens(text, { disallowedSpecial: new Set() });
  const count = loadCounter();
  for (const text of ['', '一百轮，摘要、Tools 12345 🧑‍💻 𝐀', ' abc-123 /\r\n---<|endoftext|>',
    'A'.repeat(8192), '龍'.repeat(8192), '👩‍👩‍👧‍👧'.repeat(300), 'let x = "hello"; // e\u0301'.repeat(37)]) {
    assert.equal(count(text), reference(text));
  }
  const prefix = 'a'.repeat(8191);
  assert.equal(countText(prefix + '😀中文'), reference(prefix) + reference('😀中文'));
});

process.env.XDG_CONFIG_HOME = await mkdtemp(join(tmpdir(), 'one-hundred-regressions-'));
const hooks = await import('../counter.hooks.js');
const realFetch = globalThis.fetch;
let summaryDelay = 0;
const summaryCalls = [];
const summaryHeaders = [];
globalThis.fetch = async (url, init) => {
  if (url.endsWith('/v1/models')) return Response.json({ data: [
    { id: 'selected/model', context_window: 200000 }, { id: 'group/rotation', context_window: 200000 },
    { id: 'local/small', context_window: 16384 },
  ] });
  if (url.includes('/v1/magpie/accounts')) return Response.json({ data: [{ models: [{ id: 'selected/unlisted', context_window: 800000 }] }] });
  const body = JSON.parse(init.body);
  summaryCalls.push(body);
  summaryHeaders.push(init.headers);
  if (body.model === 'restricted/model') return Response.json({ error: { message: 'client_not_allowed' } }, { status: 403 });
  if (summaryDelay) await delay(summaryDelay);
  const handoff = body.instructions.includes('<handoff>') && body.model !== 'incomplete/model';
  const text = handoff ? '<handoff>Retain the earlier decision. Tests passed. Next: finish the worker report.</handoff>' : 'Saved task summary.';
  return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text }] }] });
};
after(() => { globalThis.fetch = realFetch; });

const options = { providers: ['selected'], backupModel: 'backup/model', gatewayTimeoutMs: 1000 };
const context = session => ({ protocol: 'responses', agent: 'codex', session, options });
const history = (turns, task = 'Complete the task') => {
  const items = [{ role: 'user', content: task }];
  for (let i = 0; i < turns; i++) items.push({ role: 'assistant', content: `Step ${i}` }, { role: 'user', content: 'Continue.' });
  return items;
};

function route(body, ctx, provider = 'selected') {
  const state = { ...ctx, state: {}, provider: { id: provider, model: 'model' }, reject: (status, message) => ({ status, message }) };
  const request = structuredClone(body);
  const handled = middleware.onRequest(request, state);
  if (handled?.status) return { rejected: handled, state };
  middleware.onProvider(request, state);
  return { request, state };
}

test('custom timings apply to direct and group requests, including history-only recovery', async () => {
  const timing = { providers: ['selected'], timingVersion: 1, roundLimit: 6, fallbackAt: 9 };
  for (const protocol of ['responses', 'anthropic', 'chat']) {
    const key = protocol === 'responses' ? 'input' : 'messages';
    const usage = { responses: 'total_tokens', anthropic: 'input_tokens', chat: 'prompt_tokens' }[protocol];
    for (const model of ['selected/model', 'group/rotation']) {
      const ctx = { protocol, session: 'custom', kind: 'subagent', options: timing };
      for (let round = 5; round <= 9; round++) {
        const body = { model, [key]: history(round - 1) };
        const marked = await hooks.onRequest(body, ctx);
        const patch = marked[MARKER].patches.selected;
        assert.equal(patch.compact?.trigger, round === 9 ? 'round-9' : undefined);
        for (const request of [marked, body]) {
          const routed = route(request, ctx);
          const reply = { usage: { [usage]: 20 } };
          middleware.onResponse(reply, { ...routed.state, status: 200 });
          assert.equal(reply.usage[usage] > 20, round >= 6 && round < 9);
          assert.equal(/Earlier conversation records|Model handoff/.test(JSON.stringify(routed.request[key])), round === 9);
          if (request === marked) await hooks.onResponse(reply, { ...ctx, request, success: true });
        }
      }
    }
  }
});

test('code-only routes skip native reminders and backup work, including retries within a mixed group', async () => {
  const timing = { ...options, timingVersion: 1, roundLimit: 4, fallbackAt: 6, localProviders: ['offline'], localAt: 8, localSummary: 'code' };
  const before = summaryCalls.length;
  for (const protocol of ['responses', 'anthropic', 'chat']) {
    const key = protocol === 'responses' ? 'input' : 'messages';
    const usage = { responses: 'total_tokens', anthropic: 'input_tokens', chat: 'prompt_tokens' }[protocol];
    for (const model of ['offline/model', 'group/rotation']) {
      const ctx = { protocol, session: 'local-only', options: timing };
      for (let round = 5; round <= 9; round++) {
        const body = { model, [key]: history(round - 1), stream: true };
        const marked = await hooks.onRequest(body, ctx);
        const patch = marked[MARKER].patches.offline;
        assert.equal(patch.compact?.trigger, round >= 8 ? 'round-8' : undefined);
        for (const request of [marked, body]) {
          const local = route(request, ctx, 'offline');
          const reply = { usage: { [usage]: 42 } };
          middleware.onResponse(reply, { ...local.state, status: 200 });
          assert.equal(reply.usage[usage], 42);
          assert.equal(local.request.stream_options, undefined);
          assert.equal(JSON.stringify(local.request[key]).includes('[Local handoff'), round >= 8);
          if (model === 'group/rotation') {
            const native = route(request, ctx);
            const response = { usage: { [usage]: 42 } };
            middleware.onResponse(response, { ...native.state, status: 200 });
            const nativeCount = request[MARKER]?.patches.selected.requests;
            const reminded = nativeCount === undefined ? round === 5 : nativeCount >= timing.roundLimit;
            assert.equal(response.usage[usage] > 42, reminded, protocol + ' round ' + round);
            assert.equal(JSON.stringify(native.request[key]).includes('Earlier conversation records'), round >= 6);
            assert.deepEqual(route(request, ctx, 'unselected').request, body);
          }
          if (request === marked) await hooks.onResponse(reply, { ...ctx, request, success: true });
        }
      }
    }
  }
  assert.equal(summaryCalls.length, before);
});

test('Pirten hands off real tasks once, starts a fresh conversation and stops explicit limit retries', async () => {
  const before = summaryCalls.length;
  const rules = { role: 'developer', content: 'Keep the project rules' };
  const image = { type: 'input_image', image_url: 'data:image/png;base64,example' };
  const input = [rules, { role: 'user', content: [{ type: 'input_text', text: 'Run the build' }, image] }];
  for (let round = 0; round < 91; round++) {
    if (round === 45) input.push({ role: 'user', content: 'Check the failing test too' });
    input.push({ role: 'assistant', phase: 'commentary', content: 'Checking ' + round });
    for (const id of ['a', 'b']) input.push({ type: 'function_call', name: 'check', call_id: id + round, arguments: '{}' });
    for (const id of ['a', 'b']) input.push({ type: 'function_call_output', call_id: id + round, output: 'OK' });
  }
  input[5].output = 'build '.repeat(8000) + 'ERROR src/app.js:19 failed' + 'end '.repeat(10000);
  input.at(-1).output = 'token=private-example';
  const ctx = { ...context('pirten-direct'), options: { localProviders: ['pirten'], localAt: 92, localSummary: 'current' } };
  const body = { model: 'pirten/model', input, instructions: 'Project rules', prompt_cache_key: 'original',
    client_metadata: { thread_id: 'original', 'x-codex-window-id': 'original:3',
      'x-codex-turn-metadata': JSON.stringify({ thread_id: 'original', window_id: 'original:3', request_kind: 'turn' }) },
    previous_response_id: 'resp_original', tools: [{ type: 'function', name: 'check' }] };
  const marked = await hooks.onRequest(body, ctx);
  const { request } = route(marked, ctx, 'pirten');
  const key = request.prompt_cache_key;
  assert.ok(key && key !== body.prompt_cache_key);
  assert.equal(request.previous_response_id, undefined);
  assert.equal(request.client_metadata.thread_id, key);
  assert.equal(request.client_metadata['x-codex-window-id'], key + ':0');
  assert.deepEqual(JSON.parse(request.client_metadata['x-codex-turn-metadata']), { thread_id: key, window_id: key + ':0', request_kind: 'turn' });
  assert.equal(request.instructions, body.instructions);
  assert.deepEqual(request.tools, body.tools);
  assert.equal(request.input.length, 2);
  assert.deepEqual(request.input[0], rules);
  assert.equal(request.input[1].role, 'user');
  assert.deepEqual(request.input[1].content[1], image);
  const opening = request.input[1].content[0].text;
  assert.match(opening, /本地交接摘要.*Run the build.*Check the failing test too.*ERROR src.app.js:19 failed/s);
  assert.doesNotMatch(opening, /private-example/);
  assert.equal(historyReplies(request, 'responses'), 0);
  assert.equal(marked[MARKER].requests, 1);
  assert.match(route(body, ctx, 'pirten').request.instructions, /HANDOFF.md/);
  await hooks.onResponse({ error: { message: 'This session has reached the limit of 100 requests.' } },
    { ...ctx, request: marked, success: false });
  for (let i = 0; i < 2; i++) {
    const retry = await hooks.onRequest(body, ctx);
    assert.match(route(retry, ctx, 'pirten').rejected.message, /100 次调用上限/);
  }
  const fresh = { model: 'pirten/model', input: 'Continue from the handoff', prompt_cache_key: 'next' };
  const next = { ...ctx, session: 'next' };
  assert.deepEqual(route(await hooks.onRequest(fresh, next), next, 'pirten').request, fresh);
  const native = route({ ...fresh, input: [{ role: 'user', content: CODEX_COMPACT }] }, ctx, 'pirten');
  assert.equal(native.rejected.status, 400);
  assert.equal(summaryCalls.length, before);
});

test('Pirten starts at 1 before request 95 and stays on the same opening until the next threshold', async () => {
  const before = summaryCalls.length;
  const ctx = { ...context('pirten-rounds'), options: { localProviders: ['pirten'], localContextK: 240 } };
  const input = [{ role: 'user', content: 'Run checks' }];
  const body = { model: 'pirten/model', input, prompt_cache_key: 'same-task',
    client_metadata: { thread_id: 'task', 'x-codex-window-id': 'task:0' }, tools: [{ type: 'function', name: 'check' }] };
  let key = body.prompt_cache_key;
  let opening;
  for (let request = 1; request <= 190; request++) {
    if (request === 40) input.push({ role: 'user', content: 'Include the database checks' });
    if ([80, 92, 94, 95, 96, 99, 188, 189, 190].includes(request)) {
      const marked = await hooks.onRequest(body, ctx);
      const sent = route(marked, ctx, 'pirten').request;
      const count = (request - 1) % 94 + 1;
      assert.equal(marked[MARKER].requests, count);
      assert.deepEqual(sent.tools, body.tools);
      assert.equal(historyReplies(sent, 'responses'), count - 1);
      if (count === 1) {
        assert.notEqual(sent.prompt_cache_key, key);
        key = sent.prompt_cache_key;
        assert.equal(sent.input.length, 1);
        opening = sent.input[0];
        assert.match(opening.content, /Run checks.*Include the database checks/s);
      }
      if (opening) assert.deepEqual(sent.input[0], opening);
      else assert.deepEqual(sent, body);
      assert.equal(sent.prompt_cache_key, key);
    }
    input.push({ type: 'function_call', name: 'check', arguments: '{}', call_id: 'c' + request },
      { type: 'function_call_output', call_id: 'c' + request, output: request === 1 ? 'sample '.repeat(6000) : 'done' });
  }
  assert.equal(summaryCalls.length, before);
});

test('Pirten uses the configured round with context off and keeps worker and parent windows independent', async () => {
  const ctx = { ...context('pirten-at91'), options: { localProviders: ['pirten'], localAt: 91, localContextK: 0 } };
  const body = { model: 'pirten/model', input: history(90, 'Investigate the build'), prompt_cache_key: 'at91' };
  const keys = new Set();
  for (const id of ['parent', 'worker-a', 'worker-b']) {
    const client_metadata = { thread_id: id, 'x-codex-window-id': id + ':0' };
    const request = { ...body, client_metadata };
    const branch = { ...ctx, kind: id === 'parent' ? '' : 'subagent' };
    const marked = await hooks.onRequest(request, branch);
    const sent = route(marked, branch, 'pirten').request;
    assert.equal(marked[MARKER].requests, 1);
    assert.equal(sent.input.length, 1);
    keys.add(sent.prompt_cache_key);
    const next = await hooks.onRequest({ ...request, input: history(91, 'Investigate the build') }, branch);
    assert.equal(next[MARKER].requests, 2);
    assert.equal(route(next, branch, 'pirten').request.prompt_cache_key, sent.prompt_cache_key);
  }
  assert.equal(keys.size, 3);
});

test('Pirten budgets mixed 240K history including schemas, decisions and 182 paired tool results', async t => {
  const ctx = { ...context('pirten-budget'), options: { localProviders: ['pirten'], gatewayTimeoutMs: 30000 } };
  const input = [{ role: 'user', content: 'Check the failing test' }];
  const body = { model: 'pirten/model', input, instructions: ' project'.repeat(1500),
    tools: [{ type: 'function', name: 'check', description: ' schema'.repeat(500) }] };
  for (let i = 0; i < 91; i++) {
    if (i === 40) input.push({ role: 'user', content: 'Keep the public API' });
    const content = i === 12 ? ' detail'.repeat(8000) + ' 决定保留原接口，下一步复测。' + ' detail'.repeat(8000) : 'Step ' + i;
    input.push({ role: 'assistant', phase: 'commentary', content });
    for (const prefix of ['a', 'b']) input.push({ type: 'function_call', name: 'check', call_id: prefix + i, arguments: JSON.stringify({ step: i }) });
    for (const prefix of ['a', 'b']) {
      const info = i === 23 && prefix === 'b' ? ' ERROR src/worker.js:42 failed to load fixture ' : ' passed ';
      input.push({ type: 'function_call_output', call_id: prefix + i, output: ' log'.repeat(595) + info + ' log'.repeat(595) });
    }
  }
  const original = contextTokens(body, input, countText);
  assert.ok(original >= 240000 && original < 250000, 'input size ' + original);
  const first = await hooks.onRequest(body, ctx);
  const sent = route(first, ctx, 'pirten').request;
  const size = contextTokens(sent, sent.input, countText);
  t.diagnostic('Pirten 91 轮、182 组工具调用，估算输入 ' + original + ' → ' + size);
  assert.ok(size <= 24000, 'folded size ' + size);
  assert.equal(first[MARKER].requests, 1);
  assert.equal(historyReplies(sent, 'responses'), 0);
  assert.equal(sent.input.length, 1);
  assert.equal(sent.instructions, body.instructions);
  assert.deepEqual(sent.tools, body.tools);
  const summary = sent.input[0].content;
  assert.match(summary, /Check the failing test.*Keep the public API/s);
  assert.match(summary, /决定保留原接口，下一步复测/);
  assert.match(summary, /ERROR src.worker.js:42 failed to load fixture/);
  for (let count = 2; count <= 6; count++) {
    input.push({ role: 'assistant', content: 'Verified step ' + count }, { role: 'user', content: 'Confirm result ' + count });
    const marked = await hooks.onRequest(body, ctx);
    const next = route(marked, ctx, 'pirten').request;
    assert.equal(marked[MARKER].requests, count);
    assert.equal(next.prompt_cache_key, sent.prompt_cache_key);
    assert.deepEqual(next.input, [...sent.input, ...input.slice(-2 * (count - 1))]);
  }
});

test('Pirten allows a larger first fold to preserve a recent build report and older failure', async t => {
  const ctx = { ...context('pirten-recent'), options: { localProviders: ['pirten'], gatewayTimeoutMs: 30000 } };
  const input = [{ role: 'user', content: 'Check the build' },
    { type: 'function_call', name: 'test', call_id: 'old', arguments: '{}' },
    { type: 'function_call_output', call_id: 'old', output: ' log'.repeat(112500) + ' ERROR src/task.js:46 failed' + ' log'.repeat(112500) },
    { role: 'user', content: 'Use the new build report for the next step' },
    { type: 'function_call', name: 'test', call_id: 'new', arguments: '{}' },
    { type: 'function_call_output', call_id: 'new', output: ' last'.repeat(8500) + ' stage-31 ' + ' result'.repeat(8500) }];
  const body = { model: 'pirten/model', input, prompt_cache_key: 'recent' };
  const sent = route(await hooks.onRequest(body, ctx), ctx, 'pirten').request;
  const size = contextTokens(sent, sent.input, countText);
  t.diagnostic('Pirten 保留最新构建报告，估算输入 ' + contextTokens(body, input, countText) + ' → ' + size);
  assert.ok(size > 16000 && size <= 24000, 'folded size ' + size);
  assert.equal(sent.input.length, 1);
  assert.ok(sent.input[0].content.includes(input.at(-1).output));
  assert.match(sent.input[0].content, /ERROR src.task.js:46 failed/);
  assert.notEqual(sent.prompt_cache_key, body.prompt_cache_key);
});

test('Pirten preserves a prompt larger than its first fold target and retains useful diagnostics', async () => {
  const ctx = { ...context('pirten-fixed'), options: { localProviders: ['pirten'], gatewayTimeoutMs: 30000 } };
  const input = [{ role: 'user', content: ' important'.repeat(20000) },
    { type: 'function_call', name: 'inspect', call_id: 'a', arguments: '{}' },
    { type: 'function_call_output', call_id: 'a', output: ' log'.repeat(111000) + ' ERROR build.js:23 failed' + ' end'.repeat(111000) }];
  const body = { model: 'pirten/model', input };
  const sent = route(await hooks.onRequest(body, ctx), ctx, 'pirten').request;
  assert.equal(sent.input.length, 1);
  assert.ok(sent.input[0].content.includes(input[0].content.trim()));
  assert.match(sent.input[0].content, /ERROR build.js:23 failed/);
  assert.ok(contextTokens(sent, sent.input, countText) < 24000);
});

test('Pirten keeps the two latest real corrections in one opening even with long prompts and worker updates', async () => {
  const ctx = { ...context('pirten-steering'), options: { localProviders: ['pirten'], localContextK: 8 } };
  const corrections = ['Keep the public API and add a regression test.', 'Use the local fixture only.'];
  const input = [
    { role: 'user', content: 'Fix the report.' + ' detail'.repeat(12000) },
    { role: 'assistant', content: 'Investigating.' },
    { role: 'user', content: [
      { type: 'input_text', text: '<environment_context>cwd</environment_context>' },
      { type: 'input_text', text: corrections[0] },
    ] },
    { role: 'assistant', content: 'Ready to test.' },
    { role: 'user', content: corrections[1] },
    { role: 'user', content: '<subagent_notification>Worker finished.</subagent_notification>' },
    { type: 'function_call', name: 'test', call_id: 'last', arguments: '{}' },
    { type: 'function_call_output', call_id: 'last', output: 'Passed.' },
  ];
  const body = { model: 'pirten/model', input, conversation: 'previous' };
  const sent = route(await hooks.onRequest(body, ctx), ctx, 'pirten').request;
  assert.equal(sent.conversation, undefined);
  assert.equal(sent.input.length, 1);
  assert.equal(sent.input[0].role, 'user');
  assert.ok(sent.input[0].content.includes(corrections.join('\n')));
  assert.match(sent.input[0].content, /Fix the report.*Worker finished.*Passed/s);
  assert.ok(contextTokens(sent, sent.input, countTokens) <= 4000);
});

test('Pirten group skips background summaries and hands off only on the selected route', async () => {
  const before = summaryCalls.length;
  const ctx = { ...context('pirten-group'), options: { ...options, localProviders: ['pirten'], localAt: 8, localSummary: 'backup' } };
  let key;
  for (const n of [6, 7, 8]) {
    const body = { model: 'group/rotation', input: history(n) };
    const marked = await hooks.onRequest(body, ctx);
    const { request, state } = route(marked, ctx, 'pirten');
    if (n === 6) assert.deepEqual(request, body);
    if (n === 7) {
      key = request.prompt_cache_key;
      assert.ok(key);
      assert.equal(request.input.length, 1);
    }
    if (n === 8) {
      assert.equal(request.prompt_cache_key, key);
      assert.equal(historyReplies(request, 'responses'), 1);
    }
    assert.deepEqual(route(marked, ctx, 'unselected').request, body);
    const reply = { usage: { total_tokens: 100 } };
    middleware.onResponse(reply, { ...state, status: 200 });
    await hooks.onResponse(reply, { ...ctx, request: marked, success: true });
  }
  assert.equal(summaryCalls.length, before);
});

test('Pirten reuses a context excerpt on append and re-evaluates a changed prefix', async () => {
  const before = summaryCalls.length;
  const ctx = { ...context('pirten-context'), options: { providers: ['Pirten'], localContextK: 8, gatewayTimeoutMs: 30000 } };
  const input = [{ role: 'user', content: 'Inspect the log' },
    { type: 'function_call', name: 'read', call_id: 'first', arguments: '{}' },
    { type: 'function_call_output', call_id: 'first', output: ' output'.repeat(12000) },
    ...history(10), { type: 'function_call', name: 'read', call_id: 'last', arguments: '{}' },
    { type: 'function_call_output', call_id: 'last', output: ' final'.repeat(800) }];
  const body = { model: 'Pirten/model', input };
  const send = async () => route(await hooks.onRequest(body, ctx), ctx, 'Pirten').request;
  const first = await send();
  assert.ok(contextTokens(first, first.input, countTokens) < 8000);
  assert.equal(first.instructions, undefined);
  assert.ok(first.input[0].content.includes(input.at(-1).output));
  assert.ok(first.prompt_cache_key);
  assert.match(first.input[0].content, /omitted/);
  input.push({ role: 'user', content: 'Continue' });
  const next = await send();
  assert.deepEqual(next.input, [...first.input, input.at(-1)]);
  assert.equal(next.instructions, undefined);
  ctx.options.localContextK = 20;
  assert.deepEqual(await send(), next);
  ctx.options.localContextK = 8;
  input[2].output = 'new result';
  assert.deepEqual(await send(), body);
  assert.equal(summaryCalls.length, before);
});

test('Pirten replaces a previous opening on each new overflow and reuses it for ordinary requests', async () => {
  const ctx = { ...context('pirten-repeated'), options: { localProviders: ['pirten'], localContextK: 8 } };
  const input = [{ role: 'user', content: 'Inspect the first and second runs' }];
  const body = { model: 'pirten/model', prompt_cache_key: 'same-task', input };
  let key = body.prompt_cache_key;
  for (const id of ['one', 'two', 'three']) {
    input.push({ type: 'function_call', name: 'test', call_id: id, arguments: '{}' },
      { type: 'function_call_output', call_id: id, output: ' result'.repeat(12000) + ' ' + id });
    const marked = await hooks.onRequest(body, ctx);
    const sent = route(marked, ctx, 'pirten').request;
    assert.equal(marked[MARKER].requests, 1);
    assert.notEqual(sent.prompt_cache_key, key);
    key = sent.prompt_cache_key;
    assert.equal(sent.input.length, 1);
    assert.match(sent.input[0].content, /Inspect the first and second runs/);
    assert.ok(sent.input[0].content.includes(id));
    assert.ok(contextTokens(sent, sent.input, countTokens) <= 4000);
    input.push({ role: 'user', content: 'Please proceed' });
    const next = await hooks.onRequest(body, ctx);
    const kept = route(next, ctx, 'pirten').request;
    assert.equal(next[MARKER].requests, 2);
    assert.equal(kept.prompt_cache_key, key);
    assert.deepEqual(kept.input, [...sent.input, input.at(-1)]);
  }
});

test('Pirten retains the new window when a parallel result arrives after either handoff trigger', async () => {
  for (const trigger of ['round', 'context']) {
    const ctx = { ...context('late-' + trigger), options: { localProviders: ['pirten'], localAt: 3, localContextK: 8 } };
    const input = [
      ...history(trigger === 'round' ? 1 : 0),
      { type: 'function_call', name: 'test', arguments: '{}', call_id: 'pending' },
      { type: 'function_call', name: 'build', arguments: '{}', call_id: 'fast' },
      { type: 'function_call_output', call_id: 'fast', output: trigger === 'round' ? 'built' : ' log'.repeat(9000) },
    ];
    const body = { model: 'Pirten/model', input };
    const first = await hooks.onRequest(body, ctx);
    const sent = route(first, ctx, 'Pirten').request;
    assert.equal(first[MARKER].requests, 1);
    assert.equal(sent.input.length, 1);
    assert.ok(sent.prompt_cache_key);
    input.push({ type: 'function_call_output', call_id: 'pending', output: 'Delayed result OK' });
    const second = await hooks.onRequest(body, ctx);
    const resumed = route(second, ctx, 'Pirten').request;
    assert.equal(second[MARKER].requests, 2);
    assert.equal(resumed.prompt_cache_key, sent.prompt_cache_key);
    assert.equal(resumed.input.length, 1);
    assert.match(resumed.input[0].content, /pending.*Delayed result OK/s);
  }
});

test('Pirten preserves tool-only deltas and encrypted history when a task cannot be reconstructed', async () => {
  const worker = [{ type: 'function_call', call_id: 'a', name: 'test', arguments: '{}' },
    { type: 'function_call_output', call_id: 'a', output: ' log'.repeat(9000) }];
  const cases = [
    { previous_response_id: 'resp_last', input: worker },
    { conversation: { id: 'conv_last' }, input: worker },
    { input: [{ type: 'compaction', encrypted_content: 'opaque' }, ...history(2, 'Continue')] },
    { messages: [{ role: 'assistant', content: [{ type: 'compaction', signature: 'signed', content: 'task' }] }, ...history(2)] },
  ];
  for (const [index, data] of cases.entries()) {
    const protocol = data.messages ? 'anthropic' : 'responses';
    const ctx = { ...context('pirten-incomplete-' + index), protocol, options: { localProviders: ['pirten'], localAt: 3, localContextK: 8 } };
    const body = { model: 'pirten/model', ...data };
    const sent = route(await hooks.onRequest(body, ctx), ctx, 'pirten').request;
    const { system, instructions, ...rest } = sent;
    assert.match(system || instructions, /HANDOFF.md/);
    assert.deepEqual(rest, body);
  }
});

test('Pirten keeps concurrent hard refusals on identified windows, including nested Codex and Claude IDs', async () => {
  const error = { error: { message: 'This session has reached the limit of 100 requests.' } };
  for (const protocol of ['responses', 'anthropic']) {
    const ctx = { protocol, options: { localProviders: ['pirten'] } };
    const body = protocol === 'responses'
      ? { model: 'pirten/model', input: 'Inspect build', client_metadata: {
        'x-codex-turn-metadata': JSON.stringify({ thread_id: 'nested', window_id: 'nested:0' }),
      } }
      : { model: 'pirten/model', messages: history(1), metadata: { user_id: JSON.stringify({ session_id: 'claude-id' }) } };
    const first = await hooks.onRequest(body, ctx);
    const second = await hooks.onRequest(body, ctx);
    await hooks.onResponse(error, { ...ctx, request: first, success: false });
    await hooks.onResponse({ usage: { input_tokens: 245000 } }, { ...ctx, request: second, success: true });
    const retry = await hooks.onRequest(body, ctx);
    assert.match(route(retry, ctx, 'pirten').rejected.message, /100 次调用上限/);
  }
});

test('Pirten marks a screenshot-only tool result as omitted in a text handoff', async () => {
  const ctx = { ...context('pirten-visual'), options: { localProviders: ['pirten'], localAt: 3 } };
  const input = [...history(1), { type: 'computer_call', call_id: 'capture', action: { type: 'screenshot' } },
    { type: 'computer_call_output', call_id: 'capture', output: { type: 'computer_screenshot', image_url: 'data:image/png;base64,pixels' } }];
  const delivered = route(await hooks.onRequest({ model: 'pirten/model', input }, ctx), ctx, 'pirten').request;
  assert.equal(delivered.input.length, 1);
  assert.match(delivered.input[0].content, /capture.*computer_screenshot 已省略/s);
  assert.doesNotMatch(delivered.input[0].content, /pixels/);
});

test('Pirten uses reported usage for incremental requests and keeps the client response reference', async () => {
  const ctx = { ...context('pirten-delta'), options: { localProviders: ['pirten'], localContextK: 245 } };
  const body = { model: 'pirten/model', input: 'Check the build', client_metadata: { 'x-codex-window-id': 'delta:0' } };
  const request = await hooks.onRequest(body, ctx);
  await hooks.onResponse({ usage: { input_tokens: 239999 } }, { ...ctx, request, success: true });
  const delta = { ...body, previous_response_id: 'resp_1', input: 'Continue' };
  const under = await hooks.onRequest(delta, ctx);
  assert.deepEqual(route(under, ctx, 'pirten').request, delta);
  await hooks.onResponse({ usage: { input_tokens: 240000 } }, { ...ctx, request: under, success: true });
  const next = route(await hooks.onRequest(delta, ctx), ctx, 'pirten').request;
  assert.match(next.instructions, /Pirten/);
  assert.equal(next.previous_response_id, delta.previous_response_id);
  assert.equal(next.input, delta.input);
  assert.equal(next.prompt_cache_key, undefined);
});

test('Pirten starts Chat and Claude with one handoff while preserving instructions and client identity', async () => {
  for (const protocol of ['chat', 'anthropic']) {
    const ctx = { ...context('pirten-' + protocol), protocol, options: { localProviders: ['pirten'] } };
    const body = { model: 'pirten/model', messages: history(94) };
    if (protocol === 'chat') body.messages.unshift({ role: 'system', content: 'Project rules' });
    else {
      body.system = [{ type: 'text', text: 'Project rules' }];
      body.metadata = { user_id: JSON.stringify({ device_id: 'device', session_id: 'original' }) };
      body.messages.push({ role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'check', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'done' }] });
    }
    const sent = route(await hooks.onRequest(body, ctx), ctx, 'pirten').request;
    assert.equal(historyReplies(sent, protocol), 0);
    assert.equal(sent.messages.filter(item => item.role === 'user').length, 1);
    assert.match(sent.messages.at(-1).content, /本地交接摘要/);
    if (protocol === 'chat') {
      assert.deepEqual(sent.messages[0], body.messages[0]);
      assert.ok(sent.prompt_cache_key);
    } else {
      const user = JSON.parse(sent.metadata.user_id);
      assert.equal(user.device_id, 'device');
      assert.notEqual(user.session_id, 'original');
      assert.deepEqual(sent.system, body.system);
      assert.match(sent.messages[0].content, /done/);
    }
  }
});

test('round 92 requests a single ordinary handoff from the current model and reuses it across retries', async () => {
  for (const protocol of ['responses', 'anthropic', 'chat']) {
    const ctx = { ...context('round92'), protocol, options: { ...options, localProviders: ['local'], localAt: 92 } };
    const field = protocol === 'responses' ? 'input' : 'messages';
    const body = { model: 'local/worker-v2', [field]: history(90) };
    const before = summaryCalls.length;
    const previous = await hooks.onRequest(body, ctx);
    assert.equal(previous[MARKER].patches.local.requests, 91);
    assert.equal(summaryCalls.length, before);
    body[field] = history(91);
    body[field].splice(1, 0, { role: 'developer', content: 'Keep the rules' });
    body[field][2].content = 'Step 0 --token secret_value';
    body[field][4].content = 'ERROR build.js:17 failed. Process exited with code 2.';
    const [first, retry] = await Promise.all([hooks.onRequest(body, ctx), hooks.onRequest(body, ctx)]);
    const delivered = route(first, ctx, 'local').request;
    assert.deepEqual(route(retry, ctx, 'local').request, delivered);
    assert.equal(summaryCalls.length, before + 1);
    const summary = summaryCalls.at(-1);
    assert.equal(summary.model, body.model);
    assert.equal(summary.tools, undefined);
    assert.equal(summary.previous_response_id, undefined);
    assert.equal(compacting(summary, { protocol: 'responses' }), false);
    assert.match(summary.input[0].content[0].text, /Step 0/);
    assert.doesNotMatch(summary.input[0].content[0].text, /secret_value|Step 90/);
    assert.match(JSON.stringify(delivered[field]), /Keep the rules.*Model handoff.*earlier decision.*Step 90/s);
    assert.match(JSON.stringify(delivered[field]), /Selected original records.*ERROR build.js:17 failed.*code 2/s);
    assert.deepEqual(delivered[field].slice(-2), body[field].slice(-2));
    assert.equal(first[MARKER].patches.local.compact.trigger, 'round-92');
    assert.equal(delivered.model, body.model);
    const extended = body[field].concat(history(91).slice(1));
    await hooks.onRequest({ ...body, [field]: extended }, ctx);
    assert.equal(summaryCalls.length, before + 2);
    assert.match(summaryCalls.at(-1).input[0].content[0].text, /earlier decision/);
  }
});

test('tool headers are masked in model requests and retained evidence', async () => {
  const credentials = { Authorization: 'Basic private-header', Cookie: 'sid=private-id; user=private-user' };
  const input = [
    { role: 'user', content: 'Diagnose this error' },
    { type: 'function_call', name: 'http', call_id: 'http1', arguments: JSON.stringify({ headers: credentials, method: 'GET' }) },
    { type: 'function_call_output', call_id: 'http1', output: 'ERROR 401\nCookie: sid=private-id; user=private-user\nAuthorization: Basic private-header\nExit code: 1' },
    ...history(99),
  ];
  for (const nativeSummary of ['current', 'backup']) {
    const ctx = { ...context('sensitive-' + nativeSummary), options: { ...options, nativeSummary } };
    const marked = await hooks.onRequest({ model: 'selected/model', input }, ctx);
    const transcript = summaryCalls.at(-1).input[0].content[0].text;
    assert.match(transcript, /GET.*ERROR 401.*Exit code: 1/s);
    assert.doesNotMatch(transcript, /private-/);
    assert.doesNotMatch(marked[MARKER].patches.selected.compact.text, /private-/);
  }
  assert.ok(input[1].arguments.includes('private-header'));
});

test('a large second fold retains the previous model handoff and redacts structured tool secrets', async () => {
  const ctx = { ...context('long-second-fold'), protocol: 'anthropic', options: { localProviders: ['local'], localAt: 8, localContextK: 12 } };
  const messages = history(7);
  messages[1].content = [{ type: 'tool_use', id: 'login', name: 'login', input: { password: 'hidden-secret' } }];
  messages[2].content = [{ type: 'tool_result', tool_use_id: 'login', content: 'logged in' }];
  const body = { model: 'local/model', messages };
  const first = await hooks.onRequest(body, ctx);
  assert.ok(first[MARKER].patches.local.compact.text);
  const original = summaryCalls.at(-1).input[0].content[0].text;
  messages.push({ role: 'assistant', content: ' log'.repeat(20000) }, { role: 'user', content: 'Continue.' });
  const second = await hooks.onRequest(body, ctx);
  assert.equal(second[MARKER].patches.local.compact.trigger, 'context-12k');
  const request = summaryCalls.at(-1);
  assert.match(request.input[0].content[0].text, /earlier decision.*omitted/s);
  assert.ok(contextTokens(request, request.input, countTokens) + request.max_output_tokens < 12000);
  assert.doesNotMatch(original, /hidden-secret/);
});

test('an incomplete model handoff and a slow current model leave the task usable without duplicate billing', async () => {
  for (const model of ['incomplete/model', 'local/model']) {
    const ctx = { ...context('slow-local'), options: { localProviders: ['local', 'incomplete'], gatewayTimeoutMs: 180 } };
    const before = summaryCalls.length;
    const input = history(94);
    const provider = model.split('/')[0];
    summaryDelay = provider === 'local' ? 200 : 0;
    try {
      const request = await hooks.onRequest({ model, input }, ctx);
      const first = route(request, ctx, provider).request;
      assert.match(JSON.stringify(first.input), /Local handoff.*Step 0/s);
      if (summaryDelay) await delay(summaryDelay);
      const retry = await hooks.onRequest({ model, input }, ctx);
      assert.deepEqual(route(retry, ctx, provider).request, first);
      assert.equal(summaryCalls.length, before + 1);
    } finally { summaryDelay = 0; }
  }
});

test('only explicit backup mode sends handoffs to the configured backup and failures retain original evidence', async () => {
  for (const backupModel of ['backup/model', 'restricted/model', 'incomplete/model']) {
    const ctx = { ...context('backup-' + backupModel), options: { ...options, localProviders: ['local'], localSummary: 'backup', backupModel } };
    const body = { model: 'local/model', input: history(94) };
    const before = summaryCalls.length;
    for (let attempt = 0; attempt < 2; attempt++) {
      const delivered = route(await hooks.onRequest(body, ctx), ctx, 'local').request;
      assert.equal(delivered.model, body.model);
      assert.equal(summaryCalls.at(-1).model, backupModel);
      assert.match(JSON.stringify(delivered.input), backupModel === 'backup/model' ? /Model handoff.*earlier decision/s : /Local handoff.*Step 0/s);
    }
    assert.equal(summaryCalls.length, before + 1);
  }
});

test('V2 siblings sharing inherited history use distinct local windows when only nested turn metadata survives', async () => {
  const ctx = { ...context('same-root'), kind: 'subagent', options: { localProviders: ['local'], localAt: 4 } };
  const send = (thread, attempt) => hooks.onRequest({
    model: 'local/model', input: history(1), client_metadata: {
      'x-codex-turn-metadata': JSON.stringify({ thread_id: thread, window_id: thread + ':0', turn_id: attempt, request_kind: 'turn' }),
    },
  }, ctx).then(request => request[MARKER].patches.local);
  const [first, sibling] = await Promise.all([send('worker', 1), send('sibling', 1)]);
  assert.notEqual(first.session, sibling.session);
  assert.equal((await send('worker', 2)).session, first.session);
  const folded = await send('worker', 3);
  assert.equal(folded.compact.trigger, 'round-4');
  assert.notEqual(folded.session, first.session);
  assert.equal((await send('sibling', 2)).session, sibling.session);
});

test('a long history of short replies can use a model when labeled excerpts would grow it', async () => {
  const ctx = { ...context('short-log'), options: { localProviders: ['local'], localAt: 92, localContextK: 5 } };
  const input = history(60);
  for (const item of input) if (item.role === 'assistant') item.content = ' z'.repeat(120);
  const marked = await hooks.onRequest({ model: 'local/model', input }, ctx);
  const compact = marked[MARKER].patches.local.compact;
  assert.equal(compact?.trigger, 'context-5k');
  assert.match(compact.text, /earlier decision/);
  const delivered = route(marked, ctx, 'local').request;
  assert.ok(contextTokens(delivered, delivered.input, countTokens) < 5000);
});

test('a large fixed instruction leaves only the remaining window for the handoff', async () => {
  const input = history(8);
  for (const item of input) if (item.role === 'assistant') item.content = ' z'.repeat(40);
  const body = { model: 'local/model', instructions: ' go'.repeat(4700), input };
  for (const localSummary of ['current', 'code']) {
    const ctx = { ...context('fixed-' + localSummary), options: { localProviders: ['local'], localContextK: 5, localSummary } };
    const marked = await hooks.onRequest(body, ctx);
    const compact = marked[MARKER].patches.local.compact;
    assert.equal(compact?.trigger, 'context-5k');
    if (localSummary === 'current') assert.match(compact.text, /earlier decision/);
    const delivered = route(marked, ctx, 'local').request;
    assert.equal(delivered.instructions, body.instructions);
    assert.ok(contextTokens(delivered, delivered.input, countTokens) < 5000);
  }
});

test('plugin handoffs reserve output within a smaller current or backup model window', async () => {
  for (const localSummary of ['current', 'backup']) {
    const ctx = { ...context('small-' + localSummary), options: { localProviders: ['local'], localAt: 92, localSummary, backupModel: 'local/small' } };
    const input = history(91);
    input[1].content = ' log'.repeat(40000);
    const model = localSummary === 'current' ? 'local/small' : 'local/model';
    const marked = await hooks.onRequest({ model, input }, ctx);
    const summary = summaryCalls.at(-1);
    assert.equal(summary.model, 'local/small');
    assert.ok(contextTokens(summary, summary.input, countTokens) + summary.max_output_tokens < 16384);
    assert.match(marked[MARKER].patches.local.compact.text, /earlier decision/);
  }
});

test('incremental tool output is clipped without losing its call or resetting the turn count', async () => {
  const ctx = { ...context('delta-output'), options: { localProviders: ['local'], localContextK: 2 } };
  const body = { model: 'local/model', client_metadata: { 'x-codex-window-id': 'worker:0' }, previous_response_id: 'resp-1',
    input: [{ type: 'function_call_output', call_id: 'remote-call', output: ' log'.repeat(3000) }] };
  const marked = await hooks.onRequest(body, ctx);
  for (const source of [body, marked]) {
    const delivered = route(source, ctx, 'local').request;
    assert.equal(delivered.previous_response_id, 'resp-1');
    assert.equal(delivered.input[0].call_id, 'remote-call');
    assert.ok(delivered.input[0].output.includes('omitted'));
    assert.ok(contextTokens(delivered, delivered.input, countTokens) < 2000);
  }
  const next = await hooks.onRequest({ ...body, previous_response_id: 'resp-2', input: 'Continue' }, ctx);
  assert.equal(next[MARKER].patches.local.requests, 2);
  assert.equal(next[MARKER].patches.local.session, marked[MARKER].patches.local.session);
});

test('the visible summary counts even when the raw input with an image fits the byte shortcut', () => {
  const input = history(8);
  input[0].content = [{ type: 'input_image', image_url: 'fixture' }];
  input.push({ role: 'user', content: ' ok'.repeat(24) });
  const body = { input, model: 'local/model' };
  const visible = { body, items: input, protocol: 'responses', replies: 8, folds: new Map() };
  const prior = { local: true, cut: 10, text: ' z'.repeat(400) };
  assert.ok(contextTokens(body, input, text => Buffer.byteLength(text)) < 2000);
  const plan = contextFold(visible, { pluginFolding: true, localContextK: 2, fallbackAt: 92 }, prior);
  assert.equal(plan?.trigger, 'context-2k');
});

test('context checks ignore material already folded when the round is due', async () => {
  const ctx = { ...context('visible-context'), options: { localProviders: ['local'], localContextK: 2, localAt: 8 } };
  const input = history(7);
  input[1].content = ' log'.repeat(12000);
  const send = values => hooks.onRequest({ model: 'local/model', input: values }, ctx).then(body => body[MARKER].patches.local);
  const first = await send(input);
  assert.equal(first.compact.trigger, 'context-2k');
  const extended = input.concat(history(7).slice(1));
  assert.equal((await send(extended)).compact.trigger, 'round-8');
});

test('a V2 fork checks inherited tokens on its first request and counts only the delivered history thereafter', async () => {
  const ctx = { ...context('large-parent'), kind: 'subagent', options: { ...options, localProviders: ['local'] } };
  const metadata = { 'x-codex-turn-metadata': JSON.stringify({ thread_id: 'fork-1', window_id: 'fork-1:0' }) };
  const before = summaryCalls.length;
  const body = { model: 'group/rotation', client_metadata: metadata, instructions: ' go'.repeat(2000),
    tools: [{ type: 'function', name: 'inspect', description: ' go'.repeat(2000) }], input: [
      { role: 'developer', content: 'Keep the original project rules.' },
      { role: 'user', content: 'Complete the assignment.' },
      { type: 'function_call', name: 'inspect', arguments: '{}', call_id: 'parent' },
      { type: 'function_call_output', call_id: 'parent', output: ' go'.repeat(242000) },
      ...history(6), { role: 'user', content: 'Worker assignment: verify the output.' },
    ] };
  const low = await hooks.onRequest({ ...body, tools: [] }, { ...ctx, kind: '' });
  assert.equal(low[MARKER].patches.local.compact, undefined);
  const marked = await hooks.onRequest(body, ctx);
  const first = marked[MARKER].patches.local;
  assert.equal(first.compact.trigger, 'context-245k');
  const delivered = route(marked, ctx, 'local').request;
  assert.ok(contextTokens(delivered, delivered.input, countTokens) < 245000);
  assert.match(JSON.stringify(delivered.input), /Local handoff.*Worker assignment/s);
  assert.deepEqual(delivered.input[0], body.input[0]);
  assert.deepEqual(route(marked, ctx).request.input, body.input);
  assert.deepEqual(route(marked, ctx, 'other').request.input, body.input);
  await hooks.onResponse({ usage: { [MARKER]: { provider: 'local' } } }, { ...ctx, request: marked, success: true });
  const continued = await hooks.onRequest({ ...body, input: [...body.input, ...history(1)] }, ctx);
  assert.equal(continued[MARKER].patches.local.session, first.session);
  assert.equal(continued[MARKER].patches.local.requests, first.requests + 1);
  assert.equal(summaryCalls.length, before);
});

test('a single recent output can cross 245K without breaking its active calls or trimming the next result', async () => {
  const ctx = { ...context('large-output'), options: { localProviders: ['local'] } };
  const body = { model: 'local/model', input: [
    { role: 'user', content: 'Run the job.' },
    { type: 'function_call', name: 'exec', call_id: 'pending', arguments: '{"job":123}' },
    { type: 'function_call', name: 'log', call_id: 'log', arguments: '{}' },
    { type: 'function_call_output', call_id: 'log', output: ' go'.repeat(125000) + ' ERROR src/file.js:17 keep this ' + ' go'.repeat(125000) },
  ] };
  const before = summaryCalls.length;
  const marked = await hooks.onRequest(body, ctx);
  const first = marked[MARKER].patches.local;
  assert.equal(first.compact.trigger, 'context-245k');
  assert.equal(first.compact.model, body.model);
  assert.equal(summaryCalls.length, before + 1);
  const summary = summaryCalls.at(-1);
  assert.ok(contextTokens(summary, summary.input, countTokens) + summary.max_output_tokens < 245000);
  assert.ok(summary.input[0].content[0].text.includes('ERROR src/file.js:17 keep this'));
  const delivered = route(marked, ctx, 'local').request.input;
  assert.deepEqual(delivered[0], body.input[0]);
  assert.match(delivered[1].content, /Model handoff/);
  assert.deepEqual(delivered.slice(2, 4), body.input.slice(1, 3));
  assert.equal(delivered[4].call_id, 'log');
  assert.match(delivered[4].output, /omitted.*ERROR src\/file.js:17 keep this.*omitted/s);
  assert.ok(contextTokens(body, delivered, countTokens) < 245000);
  const nextResult = { type: 'function_call_output', call_id: 'pending', output: ' task'.repeat(20000) };
  const next = await hooks.onRequest({ ...body, input: [...body.input, nextResult] }, ctx);
  assert.equal(next[MARKER].patches.local.session, first.session);
  assert.deepEqual(route(next, ctx, 'local').request.input.at(-1), nextResult);
  ctx.options.localContextK = 0;
  const disabled = await hooks.onRequest(body, { ...ctx, session: 'disabled' });
  assert.equal(disabled[MARKER].patches.local.compact, undefined);
});

test('local context pressure works without counters and keeps Claude and Chat tool pairs intact', async () => {
  for (const protocol of ['anthropic', 'chat']) {
    const ctx = { ...context('context-' + protocol), protocol, options: { localProviders: ['local'], localContextK: 10 } };
    const output = ' event'.repeat(12000);
    const messages = protocol === 'chat' ? [
      { role: 'assistant', tool_calls: [{ id: 'run', function: { name: 'task', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'run', content: output },
    ] : [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'run', name: 'task', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'run', content: output }, { type: 'text', text: 'Finish the assignment.' }] },
    ];
    const body = { model: 'local/model', messages: [{ role: 'user', content: 'Task' }, ...messages] };
    for (const source of [body, await hooks.onRequest(body, ctx)]) {
      const delivered = route(source, ctx, 'local').request.messages;
      if (source !== body) assert.match(delivered[1].content, /Model handoff/);
      assert.deepEqual(delivered.at(-2), messages[0]);
      assert.match(JSON.stringify(delivered.at(-1)), /run.*omitted/s);
      if (protocol === 'anthropic') assert.deepEqual(delivered.at(-1).content[1], messages[1].content[1]);
      assert.ok(contextTokens(body, delivered, countTokens) < 10000);
    }
  }
});

test('an observed context limit or real usage overrides a low estimate only for the selected local window', async () => {
  const body = { model: 'local/model', input: history(8) };
  for (const [trigger, reply] of [
    ['context-usage', { usage: { input_tokens: 244000, output_tokens: 1000 } }],
    ['context-limit', { error: { code: 'context_length_exceeded' } }],
    [undefined, { error: { message: 'A timeout occurred' } }],
    [undefined, { error: { message: 'Unable to determine the maximum context length. Please try again.' } }],
    ['context-limit', { error: { message: "This model's maximum context length is 250000 tokens. However, your messages resulted in 251000 tokens." } }],
  ]) {
    const ctx = { ...context('observed-' + trigger), options: { localProviders: ['local'] } };
    const request = await hooks.onRequest(body, ctx);
    await hooks.onResponse(reply, { ...ctx, request, success: !reply.error });
    const next = await hooks.onRequest(body, ctx);
    assert.equal(next[MARKER].patches.local.compact?.trigger, trigger);
  }
});

test('a pinned V2 batch counts new requests without rotating on every interleaved result', async () => {
  const ctx = { ...context('pinned'), kind: 'subagent', options: { localProviders: ['local'], localAt: 8, localSummary: 'code' } };
  for (const model of ['local/model', 'group/rotation']) {
    const input = [
      { role: 'user', content: 'Initial assignment' },
      { type: 'function_call', name: 'run', call_id: 'pending', arguments: '{}' },
      { type: 'agent_message', author: '/root', recipient: '/root/job', content: [{ type: 'input_text', text: 'Message Type: MESSAGE' }] },
    ];
    function appendResult(index) {
      const call_id = 'call-' + index;
      input.push({ type: 'function_call', name: 'read', call_id, arguments: '{}' },
        { type: 'function_call_output', call_id, output: 'done' });
    }
    for (let index = 0; index < 120; index++) appendResult(index);
    let session;
    for (let attempt = 1; attempt <= 4; attempt++) {
      appendResult(120 + attempt);
      const body = { model, input, previous_response_id: 'previous' };
      const marked = await hooks.onRequest(body, ctx);
      const patch = marked[MARKER].patches.local;
      session ??= patch.session;
      assert.equal(patch.session, session);
      assert.equal(patch.requests, attempt);
      for (const source of [marked, body]) {
        const { request } = route(source, ctx, 'local');
        assert.equal(request.previous_response_id, 'previous');
        assert.deepEqual(request.input, input);
      }
      const reply = { usage: { [MARKER]: { provider: 'local' } } };
      await hooks.onResponse(reply, { ...ctx, request: marked, success: true });
    }
    input.push({ type: 'function_call_output', call_id: 'pending', output: 'completed pending command' }, ...history(5));
    const finished = await hooks.onRequest({ model, input }, ctx);
    const folded = route(finished, ctx, 'local').request;
    assert.notEqual(folded.prompt_cache_key, session);
    assert.match(JSON.stringify(folded.input), /Local handoff.*completed pending command/s);
  }
});

test('changing to local mode rebuilds a saved model summary from original records and keeps native calls on the requested route', async () => {
  const ctx = { ...context('switch-local'), options: { ...options, timingVersion: 1, roundLimit: 4, fallbackAt: 6 } };
  const body = { model: 'selected/model', input: history(12) };
  const previous = await hooks.onRequest(body, ctx);
  assert.equal(previous[MARKER].patches.selected.compact.model, options.backupModel);
  const before = summaryCalls.length;
  ctx.options.localProviders = ['selected'];
  const next = await hooks.onRequest(body, ctx);
  const records = JSON.stringify(route(next, ctx).request.input);
  assert.match(records, /Local handoff.*Step 0/s);
  assert.doesNotMatch(records, /Saved task summary/);
  const native = await hooks.onRequest({ ...body, input: [...body.input, { role: 'user', content: CODEX_COMPACT }] }, ctx);
  assert.equal(route(native, ctx).request.model, body.model);
  assert.equal(summaryCalls.length, before);
  ctx.options = { localProviders: [] };
  assert.equal(await hooks.onRequest(body, ctx), undefined);
});

test('an unsupported compaction error triggers early handoff only on a matching local-only native request', async () => {
  const refusal = { error: { message: '本站不支持上下文压缩，请直接新开一个会话继续' } };
  const body = { model: 'selected/model', input: history(15) };
  for (const [local, native] of [[true, true], [true, false], [false, true]]) {
    const ctx = { ...context('unsupported-' + local + native), options: local ? { localProviders: ['selected'] } : options };
    const request = await hooks.onRequest(body, { ...ctx, path: native ? '/v1/responses/compact' : '/v1/responses' });
    await hooks.onResponse(refusal, { ...ctx, request, success: false });
    const after = await hooks.onRequest(body, ctx);
    assert.equal(after[MARKER].patches.selected.compact?.trigger, local && native ? 'native-rejected' : undefined);
  }
});

test('adjusting thresholds keeps the running count and leaves space for more turns after a short fallback', async () => {
  const ctx = { ...context('edit-timing'), options: { providers: ['selected'] } };
  const send = turns => hooks.onRequest({ model: 'selected/model', input: history(turns) }, ctx);
  const original = await send(60);
  Object.assign(ctx.options, { timingVersion: 1, roundLimit: 62, fallbackAt: 64 });
  const next = await send(60);
  assert.equal(next[MARKER].requests, 62);
  assert.equal(next[MARKER].patches.selected.session, original[MARKER].patches.selected.session);
  Object.assign(ctx.options, { roundLimit: 4, fallbackAt: 6 });
  const native = await hooks.onRequest({ model: 'selected/model', input: history(61) }, { ...ctx, path: '/compact' });
  assert.equal(native[MARKER].patches.selected.compact, undefined);
  for (const backupModel of ['', 'backup/model', 'restricted/model']) {
    ctx.options.backupModel = backupModel;
    const folded = (await send(70))[MARKER].patches.selected;
    assert.equal(folded.compact.trigger, 'round-6');
    assert.equal(Boolean(folded.compact.local), backupModel !== 'backup/model');
    assert.ok(folded.requests < 4);
    const continued = (await send(71))[MARKER].patches.selected;
    assert.equal(continued.session, folded.session);
    assert.equal(continued.requests, folded.requests + 1);
    ctx.session += '-next';
  }
});

test('canceled attempts 95 and 96 leave the original history and native signal available through 99', async () => {
  const ctx = { ...context('cancel'), options: { ...options, fallbackAt: 97, backupModel: '' } };
  const body = { model: 'selected/model', input: history(94) };
  for (let turn = 95; turn <= 99; turn++) {
    const marked = await hooks.onRequest(body, ctx);
    const { request, state } = route(marked, ctx);
    assert.equal(marked[MARKER].requests, turn);
    assert.deepEqual(request.input, body.input);
    if (turn < 97) {
      await hooks.onResponse(null, { ...ctx, request: marked, success: false });
    } else {
      const reply = { usage: { total_tokens: 42 } };
      middleware.onResponse(reply, { ...state, status: 200 });
      assert.equal(reply.usage.total_tokens, 200001);
    }
  }
  const native = { ...body, input: [...body.input, { role: 'user', content: CODEX_COMPACT }] };
  assert.deepEqual(route(await hooks.onRequest(native, ctx), ctx).request.input, native.input);
  const fallback = await hooks.onRequest(body, ctx);
  assert.equal(fallback[MARKER].patches.selected.compact.trigger, 'round-100');
});

test('an early rejection affects only the matching member and window, even after a late callback', async () => {
  const error = { message: '当前会话模型已回复100轮，请压缩后继续' };
  for (const protocol of ['responses', 'anthropic', 'chat']) {
    const ctx = { ...context('rejection'), protocol, options: { providers: ['selected', 'other'] } };
    const key = protocol === 'responses' ? 'input' : 'messages';
    const body = { model: 'group/work', [key]: history(20) };
    const marked = await hooks.onRequest(body, ctx);
    const failed = { error, usage: { [MARKER]: { provider: 'selected' } } };
    await hooks.onResponse(failed, { ...ctx, request: marked, success: false });
    const sibling = await hooks.onRequest(body, { ...ctx, session: 'sibling' });
    assert.equal(sibling[MARKER].patches.selected.compact, undefined);
    const native = await hooks.onRequest(body, { ...ctx, path: '/compact' });
    assert.equal(native[MARKER].patches.selected.compact, undefined);
    const retry = await hooks.onRequest(body, ctx);
    const patches = retry[MARKER].patches;
    assert.equal(patches.other.compact, undefined);
    assert.equal(patches.selected.compact.trigger, 'provider-limit');
    assert.notEqual(patches.selected.session, marked[MARKER].patches.selected.session);
    assert.deepEqual(route(retry, ctx, 'other').request[key], body[key]);
    await hooks.onResponse({ usage: failed.usage }, { ...ctx, request: retry, success: true });
    await hooks.onResponse(failed, { ...ctx, request: marked, success: false });
    const next = await hooks.onRequest(body, ctx);
    assert.equal(next[MARKER].patches.selected.session, patches.selected.session);
    const fresh = await hooks.onRequest({ model: body.model, [key]: history(0, 'New native window') }, ctx);
    assert.equal(fresh[MARKER].patches.selected.requests, 1);
    assert.equal(fresh[MARKER].patches.selected.compact, undefined);
  }
});

test('native refusal wording and conversation limits keep distinct local handoff causes', async () => {
  const body = { model: 'selected/model', input: history(7) };
  for (const [message, trigger] of [
    ['This provider does not support context compaction', 'native-rejected'],
    ['Unsupported context compaction', 'native-rejected'],
    ['This session has reached the limit of 100 requests.', 'provider-limit'],
    ['Unsupported tool', undefined],
  ]) {
    const ctx = { ...context('refused-' + message), options: { localProviders: ['selected'] } };
    const request = await hooks.onRequest(body, { ...ctx, path: '/v1/responses/compact' });
    await hooks.onResponse({ error: { message } }, { ...ctx, request, success: false });
    const after = await hooks.onRequest(body, ctx);
    assert.equal(after[MARKER].patches.selected.compact?.trigger, trigger);
  }
});

test('usage lookup distinguishes a stream failure from stale, unrelated and overlapping failures', async () => {
  const dir = join(process.env.XDG_CONFIG_HOME, 'magpie');
  await mkdir(dir, { recursive: true });
  const now = Date.now();
  const ctx = { ...context('active'), state: { dispatched: now }, path: '/v1/responses', stream: true,
    request: { model: 'group/rotation' }, success: false };
  const row = { session: 'active', agent: 'codex', req: ctx.request.model, ep: ctx.path, provider: 'selected',
    t: new Date(now).toISOString(), request_type: 'stream', status: 200, stop: 'failed',
    err: 'This session has reached the limit of 100 requests.' };
  const unrelated = [{ ...row, t: new Date(now - 1000).toISOString() }, { ...row, session: 'different' },
    { ...row, kind: 'collab_spawn' }, { ...row, req: 'other/model' }];
  const lookup = async (...results) => {
    const lines = [...unrelated, ...results].map(result => JSON.stringify(result));
    await writeFile(join(dir, 'usage.jsonl'), lines.join('\n') + '\n');
    return detectRejection(null, ctx, {});
  };
  assert.deepEqual(await lookup(row), { provider: 'selected', trigger: 'provider-limit' });
  const rounded = { ...row, t: new Date(now - 1).toISOString(), ms: 3 };
  assert.deepEqual(await lookup(rounded), { provider: 'selected', trigger: 'provider-limit' });
  assert.equal(await lookup({ ...rounded, t: new Date(now - 2).toISOString() }), undefined);
  const native = { native: true, directProvider: 'selected', backupModel: 'backup/model' };
  assert.equal(await detectRejection({ error: { message: row.err } }, ctx, native), undefined);
  const timeout = { ...row, status: 524, err: 'A timeout occurred' };
  assert.equal(await lookup(timeout), undefined);
  assert.equal(await lookup(rounded, timeout), undefined);
  assert.equal(await lookup(row, timeout), undefined);
});

test('long handoffs and subagents preserve native encrypted context on the original request', async () => {
  for (const backupModel of ['', 'restricted/model']) {
    const ctx = { ...context(`local-${backupModel}`), kind: 'subagent', options: { ...options, backupModel } };
    const input = history(99);
    input.splice(3, 0, { role: 'developer', content: 'Project rules' }, { type: 'compaction', encrypted_content: 'native' });
    input.push({ type: 'function_call', call_id: 'read' }, { type: 'function_call_output', call_id: 'read', output: 'done' });
    const body = { model: 'selected/model', input, stream: true };
    const before = summaryCalls.length;
    const result = route(await hooks.onRequest(body, ctx), ctx);
    assert.equal(result.rejected, undefined);
    const { request } = result;
    assert.equal(request.model, body.model);
    assert.equal(request.stream, true);
    assert.ok(historyReplies(request, 'responses') < 95);
    assert.ok(request.input.some(item => item.content === 'Complete the task'));
    assert.ok(request.input.some(item => item.role === 'developer' && item.content === 'Project rules'));
    assert.ok(request.input.some(item => item.encrypted_content === 'native'));
    assert.deepEqual(request.input.slice(-2), input.slice(-2));
    const again = route(await hooks.onRequest(body, ctx), ctx).request;
    assert.deepEqual(again.input, request.input);
    assert.equal(summaryCalls.length, before + (backupModel ? 0 : 1));
    if (!backupModel) assert.doesNotMatch(JSON.stringify(summaryCalls.at(-1)), /encrypted_content/);
  }
});

test('default fallback keeps native requests and uses the current model once per fold', async () => {
  const before = summaryCalls.length;
  const ctx = { ...context('default'), options: { ...options, backupModel: '' } };
  const body = { model: 'selected/model', input: history(99) };
  const native = route(await hooks.onRequest({ ...body, input: [...body.input, { role: 'user', content: CODEX_COMPACT }] }, ctx), ctx);
  assert.equal(native.request.input.length, body.input.length + 1);
  assert.equal(summaryCalls.length, before);
  for (const turns of [99, 199]) {
    const { request } = route(await hooks.onRequest({ ...body, input: history(turns) }, ctx), ctx);
    assert.ok(historyReplies(request, 'responses') < 95);
    assert.ok(JSON.stringify(request.input).includes(`Step ${turns - 1}`));
    assert.match(JSON.stringify(request.input), /Model handoff.*earlier decision/);
    assert.equal(summaryCalls.at(-1).model, body.model);
  }
  assert.equal(summaryCalls.length, before + 2);
});

test('native-first 92/95 honors the caller UA without copying session headers into either summary path', async () => {
  const options = { providers: ['selected'], timingVersion: 1, roundLimit: 92, fallbackAt: 95,
    backupModel: 'backup/model', summaryUserAgents: { codex: 'configured-codex/1', claude: 'configured-claude/2' } };
  for (const method of ['current', 'backup', 'code']) {
    const ctx = { ...context('native-ua-' + method), kind: 'subagent', options: { ...options, nativeSummary: method },
      caller: { agent: 'claude' }, headers: { 'User-Agent': 'real-client-test/1.3', cookie: 'private', 'x-magpie-session': 'history' } };
    const before = summaryCalls.length;
    for (let turn = 92; turn <= 95; turn++) {
      const request = { model: 'selected/model', input: history(turn - 1), prompt_cache_key: 'task-window' };
      const marked = await hooks.onRequest(request, ctx);
      const routed = route(marked, ctx);
      const reply = { usage: { total_tokens: 105 } };
      middleware.onResponse(reply, { ...routed.state, status: 200 });
      assert.equal(reply.usage.total_tokens > 200000, turn < 95);
      assert.equal(summaryCalls.length - before, turn === 95 && method !== 'code' ? 1 : 0);
      assert.equal(marked[MARKER].patches.selected.compact?.trigger, turn === 95 ? 'round-95' : undefined);
    }
    if (method === 'code') continue;
    const summary = summaryCalls.at(-1);
    assert.equal(summary.model, method === 'current' ? 'selected/model' : 'backup/model');
    assert.equal(summary.prompt_cache_key, undefined);
    assert.deepEqual(summaryHeaders.at(-1), { 'user-agent': 'real-client-test/1.3', 'content-type': 'application/json', authorization: 'Bearer magpie-roundguard-summary' });
  }
  assert.equal(await summaryUA({ agent: 'codex', caller: { agent: 'claude' }, options }), 'configured-claude/2');
  assert.equal(await summaryUA({ agent: 'antigravity', options, userAgent: 'broken\nheader' }), 'antigravity');
});

test('archived user agents are scoped to one local agent and session', async () => {
  const dir = join(process.env.XDG_CONFIG_HOME, 'magpie');
  const archive = '2026-01-02/123456-0123456789abcdef';
  const row = { agent: 'codex', origin: 'local', session: 'matching', client_ip: '127.0.0.1', status: 200, archive };
  await mkdir(join(dir, 'request-archive', '2026-01-02'), { recursive: true });
  const newer = { ...row, archive: '2026-01-02/123457-fedcba9876543210' };
  const rows = [row, { ...newer, status: 403 }, { ...newer, client_ip: '192.0.2.5' }];
  await writeFile(join(dir, 'usage.jsonl'), rows.map(entry => JSON.stringify(entry)).join('\n'));
  const request = { headers: { 'User-Agent': ['actual-fixture/7.5'], Cookie: ['private'] }, body: 'user content' };
  await writeFile(join(dir, 'request-archive', archive + '.json'), JSON.stringify({ id: archive, call: { agent: row.agent }, request }));
  await writeFile(join(dir, 'request-archive', newer.archive + '.json'), JSON.stringify({ id: newer.archive, call: { agent: row.agent },
    request: { headers: { 'User-Agent': ['another-ua/1.0'] }, body: '' } }));
  assert.deepEqual(await recentClientAgents(), { codex: 'actual-fixture/7.5' });
  await writeFile(join(dir, 'request-archive', newer.archive + '.json'), JSON.stringify({ id: newer.archive, call: { agent: row.agent },
    request: { headers: {}, body: '' } }));
  await writeFile(join(dir, 'usage.jsonl'), [row, newer].map(entry => JSON.stringify(entry)).join('\n'));
  assert.deepEqual(await recentClientAgents(), { codex: 'actual-fixture/7.5' });
  assert.equal(await summaryUA(row), 'actual-fixture/7.5');
  await writeFile(join(dir, 'usage.jsonl'), JSON.stringify(row));
  assert.equal(await summaryUA(row), 'actual-fixture/7.5');
  assert.equal(await summaryUA({ ...row, session: 'another' }), 'codex');
  assert.equal(await summaryUA({ ...row, agent: 'claude' }), 'claude');
  assert.equal(await summaryUA({ ...row, caller: { agent: 'codex', via: ['remote'] } }), 'codex');
});

test('a denied backup falls back in the same request and is not retried on continue', async () => {
  const ctx = { ...context('denied'), options: { ...options, backupModel: 'restricted/model' } };
  const body = { model: 'selected/model', input: history(99) };
  const before = summaryCalls.length;
  for (let i = 0; i < 2; i++) {
    const result = route(await hooks.onRequest(body, ctx), ctx);
    assert.equal(result.rejected, undefined);
    assert.ok(historyReplies(result.request, 'responses') < 95);
  }
  assert.equal(summaryCalls.length - before, 1);
});

test('an interrupted old call does not pin the window or invent a result, and recent calls stay intact', async () => {
  const ctx = { ...context('interrupted'), options: { ...options, backupModel: '' } };
  const input = history(100);
  input.splice(1, 0, { type: 'function_call', call_id: 'aborted', name: 'read_file', arguments: '{}' });
  input.push({ type: 'function_call', call_id: 'pending', name: 'read_file', arguments: '{}' });
  const body = { model: 'selected/model', input };
  const first = route(await hooks.onRequest(body, ctx), ctx).request;
  assert.ok(historyReplies(first, 'responses') < 95);
  assert.ok(JSON.stringify(first.input).includes('aborted'));
  assert.ok(!first.input.some(item => item.type === 'function_call_output'));
  assert.deepEqual(first.input.at(-1), input.at(-1));
  const next = route(await hooks.onRequest(body, ctx), ctx).request;
  assert.equal(next.prompt_cache_key, first.prompt_cache_key);
});

test('local folding retains generated images and computer screenshots as image inputs', async () => {
  const ctx = { ...context('media'), options: { ...options, backupModel: '' } };
  const input = history(99);
  const screenshot = 'data:image/png;base64,' + 'A'.repeat(2000);
  input.splice(1, 0, { type: 'image_generation_call', result: 'QUJD', output_format: 'webp' },
    { type: 'computer_call', call_id: 'screen', action: { type: 'screenshot' } },
    { type: 'computer_call_output', call_id: 'screen', output: { type: 'computer_screenshot', image_url: screenshot } });
  const { request } = route(await hooks.onRequest({ model: 'selected/model', input }, ctx), ctx);
  const images = request.input.flatMap(item => item.content || []).filter(part => part.type === 'input_image');
  assert.deepEqual(images.map(image => image.image_url), ['data:image/webp;base64,QUJD', screenshot]);
});

test('Claude server search results stay available after local folding', async () => {
  const ctx = { protocol: 'anthropic', agent: 'claude', session: 'search', options: { ...options, backupModel: '' } };
  const messages = history(99);
  messages.splice(1, 0, { role: 'assistant', content: [
    { type: 'server_tool_use', id: 'search', name: 'web_search', input: { query: 'API docs' } },
    { type: 'web_search_tool_result', tool_use_id: 'search', content: [{ type: 'web_search_result', url: 'https://example.org/api', title: 'Docs', encrypted_content: 'opaque' }] },
  ] });
  const { request } = route(await hooks.onRequest({ model: 'selected/model', messages }, ctx), ctx);
  const folded = JSON.stringify(request.messages);
  assert.match(folded, /API docs/);
  assert.match(folded, /example.org\/api/);
  assert.doesNotMatch(folded, /opaque/);
});

test('unselected direct providers are never marked or summarized', async () => {
  const body = { model: 'untouched/model', input: history(150) };
  const before = summaryCalls.length;
  assert.equal(await hooks.onRequest(body, context('untouched')), undefined);
  assert.equal(body[MARKER], undefined);
  assert.equal(summaryCalls.length, before);
});

test('parallel tools, reasoning and commentary within a response count once', () => {
  const input = [{ role: 'user', content: 'Read in parallel' }];
  for (let turn = 0; turn < 24; turn++) {
    input.push({ type: 'reasoning' }, { role: 'assistant', content: 'Reading' });
    for (let i = 0; i < 4; i++) input.push({ type: 'function_call', call_id: `${turn}-${i}` });
    for (let i = 0; i < 4; i++) input.push({ type: 'function_call_output', call_id: `${turn}-${i}`, output: 'done' });
  }
  assert.equal(historyReplies({ input }, 'responses'), 24);
});

test('quoted compaction text keeps ordinary task routing and is restored upstream', async () => {
  const ctx = context('quoted');
  const question = `Explain this log: ${CODEX_COMPACT}`;
  const body = { model: 'selected/model', input: [...history(99), { role: 'user', content: question }], client_metadata: { 'x-codex-turn-metadata': '{"request_kind":"turn"}' } };
  assert.equal(compacting(body, ctx), false);
  const handled = await hooks.onRequest(body, ctx);
  const { request } = route(handled, ctx);
  assert.equal(request.model, body.model);
  assert.equal(request.input.at(-1).content, question);
  assert.ok(!JSON.stringify(summaryCalls.at(-1).input).includes(question));
});

test('native compaction reuses the saved summary and renews the upstream cache session', async () => {
  const ctx = context('native-summary');
  const input = history(99);
  const short = await hooks.onRequest({ model: 'selected/model', input }, ctx);
  const first = route(short, ctx).request;
  assert.ok(first.input.length <= 14);
  const count = summaryCalls.length;
  const native = await hooks.onRequest({ model: 'selected/model', input: [...input, { role: 'user', content: CODEX_COMPACT }] }, ctx);
  const request = route(native, ctx).request;
  assert.ok(request.input.length <= 15);
  assert.match(request.input[0].content, /Saved task summary/);
  assert.equal(request.prompt_cache_key, first.prompt_cache_key);
  assert.equal(summaryCalls.length, count);
  const nextWindow = await hooks.onRequest({ model: 'selected/model', input: [{ role: 'user', content: 'Native summary of prior work' }] }, ctx);
  assert.notEqual(route(nextWindow, ctx).request.prompt_cache_key, first.prompt_cache_key);
});

test('a slow backup falls back locally within the same hook budget and its late reply is ignored', async () => {
  const ctx = { ...context('short-timeout'), options: { ...options, gatewayTimeoutMs: 100 } };
  summaryDelay = 150;
  const before = summaryCalls.length;
  const body = { model: 'selected/model', input: history(99) };
  const pending = await hooks.onRequest(structuredClone(body), ctx);
  const first = route(pending, ctx).request;
  assert.ok(historyReplies(first, 'responses') < 95);
  assert.match(JSON.stringify(first.input), /Earlier conversation records/);
  await delay(180);
  summaryDelay = 0;
  const retry = await hooks.onRequest(structuredClone(body), ctx);
  const next = route(retry, ctx).request;
  assert.deepEqual(next.input, first.input);
  assert.equal(next.prompt_cache_key, first.prompt_cache_key);
  assert.equal(summaryCalls.length - before, 1);
  assert.equal(hookWaitMs({}), 750);
  assert.ok(hookWaitMs({ gatewayTimeoutMs: 100 }) < 100);
});

test('when the asynchronous hook is unavailable, long histories still fold on selected attempts only', () => {
  for (const protocol of ['responses', 'anthropic', 'chat']) {
    const ctx = { ...context('missing-hook'), protocol };
    const key = protocol === 'responses' ? 'input' : 'messages';
    for (const model of ['selected/model', 'group/test']) {
      const body = { model, [key]: history(99), stream: true };
      const guarded = route(body, ctx).request;
      assert.ok(guarded);
      assert.equal(guarded.model, model);
      assert.ok(historyReplies(guarded, protocol) < 95);
      assert.match(JSON.stringify(guarded[key]), /Earlier conversation records/);
      const session = protocol === 'anthropic' ? JSON.parse(guarded.metadata.user_id).session_id : guarded.prompt_cache_key;
      assert.ok(session);
      assert.deepEqual(route(body, ctx, 'untouched').request, body);
      const short = { ...body, [key]: history(2) };
      assert.deepEqual(route(short, ctx).request, short);
      const native = { ...ctx, path: '/v1/responses/compact' };
      assert.deepEqual(route(body, native).request, body);
      assert.deepEqual(route(body, { ...ctx, options: { ...options, enabled: false } }).request, body);
    }
  }
});

test('group summaries use only history actually delivered to the selected member', async () => {
  const ctx = context('rotation');
  const input = history(98, 'Selected group work');
  const before = summaryCalls.length;
  const marked = await hooks.onRequest({ model: 'group/rotation', input }, ctx);
  assert.equal(summaryCalls.length, before);
  const selected = route(marked, ctx);
  const reply = { usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 } };
  middleware.onResponse(reply, { ...selected.state, status: 200 });
  await hooks.onResponse(reply, { ...ctx, request: marked, success: true });
  const unrelated = [...input, { role: 'user', content: 'UNSELECTED_PRIVATE_INSTRUCTION' }];
  const next = await hooks.onRequest({ model: 'group/rotation', input: unrelated }, ctx);
  const untouched = route(next, ctx, 'untouched');
  assert.deepEqual(untouched.request.input, unrelated);
  assert.equal(summaryCalls.length - before, 1);
  assert.ok(!JSON.stringify(summaryCalls.at(-1)).includes('UNSELECTED_PRIVATE_INSTRUCTION'));
  await hooks.onResponse({ usage: {} }, { ...ctx, request: next, success: true });
  assert.equal(summaryCalls.length - before, 1);
});

test('a callable model outside the short catalog uses full account metadata', async () => {
  assert.equal(await modelContext('selected/unlisted', AbortSignal.timeout(1000)), 800000);
  const ctx = context('unlisted');
  const body = await hooks.onRequest({ model: 'selected/unlisted', input: history(94) }, ctx);
  assert.equal(body[MARKER].context, 800000);
});

test('forked Claude subagents distinguish child assignments beyond inherited tools', () => {
  const inherited = [{ role: 'user', content: 'Parent task' }, { role: 'assistant', content: [{ type: 'tool_use', id: 'parent-read' }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'parent-read', content: 'done' }] }];
  const body = id => ({ model: 'selected/claude', messages: [...inherited, { role: 'user', content: `Child assignment ${id}` }, { role: 'assistant', content: [{ type: 'tool_use', id: `child-${id}` }] }] });
  const ctx = { agent: 'claude', protocol: 'anthropic', kind: 'subagent', session: 'parent' };
  assert.notEqual(windowIdentity(body('a'), ctx), windowIdentity(body('b'), ctx));
  const movedCache = body('a');
  movedCache.messages[0].cache_control = { type: 'ephemeral' };
  assert.equal(windowIdentity(body('a'), ctx), windowIdentity(movedCache, ctx));
});

test('request-per-minute errors keep their original status and message', () => {
  const error = { error: { type: 'rate_limit_error', message: 'This session has a rate limit of 100 requests per minute. Retry after 20 seconds.' } };
  const original = structuredClone(error);
  middleware.onResponse(error, { protocol: 'anthropic', state: { active: true }, status: 429 });
  assert.deepEqual(error, original);
});

test('a moved Claude cache hint preserves a summary but changed tool input invalidates it', () => {
  const original = history(16);
  original[1].content = [{ type: 'tool_use', id: 'cache-tool', input: { cache_control: 'user data' }, cache_control: { type: 'ephemeral' } }];
  const compact = summaryPrefix(original, original, 'anthropic');
  const moved = structuredClone(original);
  delete moved[1].content[0].cache_control;
  assert.equal(matchesSummary(moved, compact), true);
  moved[1].content[0].input.cache_control = 'different user data';
  assert.equal(matchesSummary(moved, compact), false);
});
