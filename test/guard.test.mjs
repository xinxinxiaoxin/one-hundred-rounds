import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as middleware from '../guard.middleware.js';
import { historyReplies, compacting, windowIdentity, isRoundLimit, MARKER } from '../lib/policy.js';
import { prefixCut, applySummary, matchesSummary } from '../lib/compact.mjs';
import { createStore, digest } from '../lib/state.mjs';
import { createSummaryJobs } from '../lib/summary-jobs.mjs';

test('Codex 主会话和继承历史的子会话使用独立窗口', () => {
  const body = { model: 'first/gpt', input: [{ role: 'user', content: 'task' }], prompt_cache_key: 'parent' };
  assert.notEqual(windowIdentity(body, { protocol: 'responses' }), windowIdentity({ ...body, prompt_cache_key: 'child' }, { protocol: 'responses' }));
  assert.notEqual(windowIdentity(body, { protocol: 'responses' }), windowIdentity(body, { protocol: 'responses', kind: 'subagent' }));
});

test('Claude 子代理共享 session 时按任务区分', () => {
  const ctx = { protocol: 'anthropic', session: 'same', kind: 'subagent' };
  assert.notEqual(windowIdentity({ messages: [{ role: 'user', content: 'read A' }] }, ctx), windowIdentity({ messages: [{ role: 'user', content: 'read B' }] }, ctx));
  const body = id => ({ messages: [{ role: 'user', content: 'same task' }, { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: {} }] }] });
  assert.notEqual(windowIdentity(body('child-a'), ctx), windowIdentity(body('child-b'), ctx));
});

test('工具续接计数，原生压缩请求不当成普通任务', () => {
  assert.equal(historyReplies({ input: [{ type: 'reasoning' }, { type: 'function_call', call_id: 'a' }, { type: 'function_call_output', call_id: 'a' }] }, 'responses'), 1);
  assert.equal(compacting({ messages: [], system: 'You are a helpful AI assistant tasked with summarizing conversations.' }, { protocol: 'anthropic' }), true);
  assert.equal(compacting({ input: [{ type: 'compaction_trigger' }] }, { protocol: 'responses' }), true);
});

test('裁剪保留成组工具调用和输出，旧摘要只匹配相同历史前缀', () => {
  const items = Array.from({ length: 20 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: `text ${index}` }));
  items[7] = { type: 'function_call', call_id: 'parallel', name: 'read', arguments: '{}' };
  items[10] = { type: 'function_call_output', call_id: 'parallel', output: 'done' };
  const cut = prefixCut(items);
  assert.equal(cut, 7);
  const compact = { cut, prefix: digest(items.slice(0, cut)), text: 'summary' };
  assert.equal(matchesSummary(items, compact), true);
  assert.equal(matchesSummary([{ role: 'user', content: 'different' }, ...items.slice(1)], compact), false);
  const result = applySummary(items, compact);
  assert.equal(result.find(item => item.call_id === 'parallel').type, 'function_call');
  assert.ok(result.some(item => item.type === 'function_call_output'));
});

test('供应商切换按实际去向生效，并保留真实 input/output', () => {
  const ctx = { state: {}, protocol: 'responses', provider: { id: 'first', model: 'gpt' } };
  const body = { model: 'group/test', input: [], [MARKER]: { providers: ['first'], requests: 95, roundLimit: 95, context: 200000, patches: {} } };
  middleware.onRequest(body, ctx);
  assert.equal(body[MARKER], undefined);
  middleware.onProvider(body, ctx);
  const response = { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 } } };
  middleware.onEvent(response, ctx);
  assert.equal(response.response.usage.total_tokens, 200001);
  assert.equal(response.response.usage.input_tokens, 100);
  ctx.provider = { id: 'second', model: 'gpt' };
  middleware.onProvider(body, ctx);
  const unrelated = { type: 'response.completed', response: { status: 'completed', usage: { total_tokens: 105 } } };
  middleware.onEvent(unrelated, ctx);
  assert.equal(unrelated.response.usage.total_tokens, 105);
});

test('只将明确的会话100次错误转换为上下文错误', () => {
  assert.equal(isRoundLimit({ message: 'This session has reached the limit of 100 requests. Please compact.' }), true);
  assert.equal(isRoundLimit({ message: '429 too many requests, 100 requests per minute' }), false);
  assert.equal(isRoundLimit({ message: '余额不足' }), false);
  const ctx = { state: { active: true }, protocol: 'anthropic', status: 400 };
  const response = { error: { code: 'rate_limit_exceeded', message: 'This session has reached the limit of 100 requests' } };
  middleware.onResponse(response, ctx);
  assert.equal(response.error.code, 'context_length_exceeded');
  const codex = { error: { code: 'session_limit', message: 'This session has reached the limit of 100 requests' } };
  middleware.onResponse(codex, { ...ctx, protocol: 'responses' });
  assert.equal(codex.error.code, 'session_limit');
});

test('相同会话串行保存，重载后计数仍在', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'round-guard-state-'));
  const path = join(folder, 'state.json');
  const store = createStore(path);
  await Promise.all(Array.from({ length: 8 }, () => store.update('one', window => ++window.requests)));
  const restored = createStore(path);
  assert.equal(await restored.update('one', window => window.requests), 8);
});

test('摘要超出一次钩子的预算时复用同一次生成，等待期间不发普通请求', async () => {
  const jobs = createSummaryJobs();
  let finish;
  let calls = 0;
  const controller = new AbortController();
  const makeSummary = () => { calls++; return new Promise(resolve => { finish = resolve; }); };
  const first = jobs.wait('session', makeSummary, controller.signal);
  await Promise.resolve();
  controller.abort();
  assert.deepEqual(await first, { pending: true });
  finish({ text: 'summary' });
  const result = await jobs.wait('session', makeSummary, new AbortController().signal);
  assert.equal(result.summary.text, 'summary');
  assert.equal(calls, 1);
  const ctx = { state: {}, reject: (status, message) => ({ status, message }) };
  const rejected = middleware.onRequest({ [MARKER]: { hold: { status: 503, message: '摘要进行中' } } }, ctx);
  assert.equal(rejected.status, 503);
});
