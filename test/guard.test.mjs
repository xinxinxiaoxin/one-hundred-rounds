import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as middleware from '../guard.middleware.js';
import { historyReplies, compacting, windowIdentity, isRoundLimit, MARKER } from '../lib/policy.js';
import { prefixCut, applySummary, matchesSummary } from '../lib/compact.mjs';
import { createStore, digest } from '../lib/state.mjs';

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
  assert.equal(isRoundLimit('当前会话模型已回复100轮，请压缩后继续'), true);
  assert.equal(isRoundLimit('对话100次上限，请先压缩。'), true);
  assert.equal(isRoundLimit('当前会话最多可发送 100 次请求'), true);
  assert.equal(isRoundLimit('当前会话已达到 1100 次限制'), false);
  assert.equal(isRoundLimit('本次会话上限为每分钟100次'), false);
  assert.equal(isRoundLimit('This conversation has a limit of 100 requests per 60 seconds.'), false);
  assert.equal(isRoundLimit('Your session has exceeded its limit of 100 requests in 60 seconds.'), false);
  assert.equal(isRoundLimit('This session has a limit of 100 requests/minute.'), false);
  assert.equal(isRoundLimit('This session has reached the limit of 100 requests per-minute.'), false);
  assert.equal(isRoundLimit('This session has reached the limit of 100 requests within a 60-second window.'), false);
  for (const interval of ['every minute', 'in the past minute', 'in one minute']) {
    assert.equal(isRoundLimit('This session has reached the limit of 100 requests ' + interval), false);
  }
  assert.equal(isRoundLimit('当前会话一分钟内最多 100 次请求'), false);
  assert.equal(isRoundLimit('当前会话限制 100 次/分钟'), false);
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

test('第95轮只在成功的最终流事件上补发原生提示', () => {
  const state = { active: true, guard: { requests: 95, roundLimit: 95, context: 200000 } };
  const ctx = { state, protocol: 'responses', status: 200 };
  const completed = { type: 'response.completed', response: { status: 'completed' } };
  middleware.onEvent(completed, ctx);
  assert.deepEqual(completed.response.usage, { input_tokens: 0, output_tokens: 0, total_tokens: 200001 });
  const failed = { type: 'response.failed', response: { status: 'failed', error: { message: 'canceled' } } };
  middleware.onEvent(failed, ctx);
  assert.equal(failed.response.usage, undefined);
  const anthropic = { ...ctx, protocol: 'anthropic', state: { active: true, guard: { requests: 95, roundLimit: 95, context: 200000 } } };
  const start = { type: 'message_start', message: { usage: { input_tokens: 100 } } };
  middleware.onEvent(start, anthropic);
  assert.equal(start.message.usage.input_tokens, 100);
  const error = { type: 'error', error: { message: 'stream interrupted' } };
  middleware.onEvent(error, anthropic);
  assert.equal(start.message.usage.input_tokens, 100);
  const delta = { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } };
  middleware.onEvent(delta, anthropic);
  assert.equal(delta.usage.input_tokens, 200001);
  for (const finish_reason of ['length', 'content_filter']) {
    const chat = { state: { active: true, guard: { requests: 95, roundLimit: 95, context: 200000 } }, protocol: 'chat' };
    const final = { choices: [{ finish_reason }] };
    middleware.onEvent(final, chat);
    assert.equal(final.usage.prompt_tokens, 200001);
    assert.equal(final.usage.total_tokens, 200001);
  }
});

test('相同会话串行保存，重载后计数仍在', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'round-guard-state-'));
  const path = join(folder, 'state.json');
  const store = createStore(path);
  await Promise.all(Array.from({ length: 8 }, () => store.update('one', window => ++window.requests)));
  const restored = createStore(path);
  assert.equal(await restored.update('one', window => window.requests), 8);
});

test('旧会话摘要不会串到另一个 Claude 原生压缩窗口', () => {
  const ctx = { protocol: 'anthropic', session: 'shared' };
  const window = signature => ({ messages: [
    { role: 'assistant', content: [{ type: 'compaction', signature, content: 'Continue the assignment' }] },
    { role: 'user', content: 'Continue' },
  ] });
  const current = window('first');
  assert.notEqual(windowIdentity(current, ctx), windowIdentity(window('next'), ctx));
  assert.equal(historyReplies(current, 'anthropic'), 0);
});
