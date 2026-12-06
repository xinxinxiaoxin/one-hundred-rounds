import assert from 'node:assert/strict';
import test from 'node:test';
import { digest } from '../lib/state.mjs';
import { CLAUDE_COMPACT, CODEX_COMPACT, MARKER, compacting, directProviderOf, handles, nativeWindowSession, optionsOf, stableClaudeItem, windowIdentity } from '../lib/policy.js';
import * as guard from '../guard.middleware.js';

const options = optionsOf({ providers: ['selected'] });
const mark = { providers: options.providers, patches: {}, requests: 95, roundLimit: 95, context: 200000 };
const claude = { protocol: 'anthropic', session: 'parent', kind: 'subagent' };
const tool = id => ({ role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: {} }] });
const result = id => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'OK' }] });
const user = content => ({ role: 'user', content });

test('bare aliases and auto groups use the selected provider on the actual attempt', () => {
  for (const model of ['sonnet', 'gpt-6', 'auto/model', 'group/rotation']) {
    const ctx = { protocol: 'responses', options, state: {} };
    const body = { model, input: 'Task' };
    assert.equal(handles(body, ctx, options), true);
    assert.equal(directProviderOf(model, options.providers), undefined);
    guard.onRequest({ ...body, [MARKER]: mark }, ctx);
    for (const provider of ['selected', 'untouched']) {
      ctx.provider = { id: provider, model: 'model' };
      guard.onProvider(structuredClone(body), ctx);
      const response = { usage: { input_tokens: 30, total_tokens: 40 } };
      const event = { type: 'response.completed', response: { ...response, status: 'completed' } };
      assert.equal(Boolean(guard.onResponse(response, { ...ctx, status: 200 })), provider === 'selected');
      assert.equal(Boolean(guard.onEvent(event, ctx)), provider === 'selected');
      assert.equal(response.usage.total_tokens, provider === 'selected' ? 200001 : 40);
    }
  }
  assert.equal(handles({ model: 'untouched/model' }, { protocol: 'responses' }, options), false);
});

test('plain string input and colliding text blocks restore precisely on every provider attempt', () => {
  const quote = `Explain this line verbatim: ${CODEX_COMPACT}`;
  const routed = 'Explain this line verbatim: You are performing a CONTEXT CHECKPOINT SUMMARY.';
  for (const input of [quote, [user([{ type: 'input_text', text: quote }, { type: 'input_text', text: routed }])]]) {
    const body = { model: 'auto/model', input: structuredClone(input), [MARKER]: mark };
    const ctx = { protocol: 'responses', state: {} };
    assert.equal(compacting(body, ctx), false);
    guard.onRequest(body, ctx);
    assert.ok(!JSON.stringify(body.input).includes(CODEX_COMPACT));
    for (const provider of ['selected', 'untouched']) {
      const attempt = structuredClone(body);
      guard.onProvider(attempt, { ...ctx, provider: { id: provider, model: 'model' } });
      assert.deepEqual(attempt.input, input);
    }
  }
});

test('Claude recognizes the client compaction preamble without mistaking user quotes for a new window', () => {
  const preamble = 'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\n- You already have all the context you need in the conversation above.';
  const ask = `${CLAUDE_COMPACT}, paying close attention to the user's explicit requests and your previous actions.`;
  const messages = [user([{ type: 'text', text: preamble }, { type: 'text', text: ask }])];
  assert.equal(compacting({ messages }, claude), true);
  const quoted = `Explain the following prompt:\n${preamble}\n${ask}`;
  const body = { messages: [user(quoted)], [MARKER]: mark };
  const ctx = { ...claude, state: {} };
  assert.equal(compacting(body, ctx), false);
  guard.onRequest(body, ctx);
  assert.ok(!body.messages[0].content.includes(CLAUDE_COMPACT));
  guard.onProvider(body, { ...ctx, provider: { id: 'selected', model: 'model' } });
  assert.equal(body.messages[0].content, quoted);
});

test('fork assignments and first child tools stay stable through normal user follow-ups', () => {
  const parent = [user('parent'), tool('parent-read'), result('parent-read')];
  const body = (messages, tail = []) => ({ messages: [...messages, ...tail] });
  const child = name => [...parent, user(`Check ${name}`), tool(`child-${name}`), result(`child-${name}`)];
  const branch = child('A');
  const original = windowIdentity(body(branch), claude);
  assert.notEqual(original, windowIdentity(body(child('B')), claude));
  assert.equal(original, windowIdentity(body(branch, [user('Include the third fixture'), tool('later'), result('later')]), claude));
  assert.equal(original, windowIdentity(body(branch, [user(`Help me understand ${CLAUDE_COMPACT}`)]), claude));
  const tagged = structuredClone(branch);
  tagged[0].cache_control = { type: 'ephemeral' };
  assert.equal(original, windowIdentity(body(tagged), claude));
});

test('Claude parallel forks have separate windows from their launch, even with identical directives', () => {
  const ids = ['parallel-a', 'parallel-b'];
  const parallel = { role: 'assistant', content: ids.map(id => ({ type: 'tool_use', name: 'Agent', id, input: { subagent_type: 'fork' } })) };
  const directive = { type: 'text', text: '<fork-boilerplate>\nYou are a worker fork. The transcript above is the parent\'s history.\n</fork-boilerplate>\n\nYour directive: Read the fixture.' };
  const body = (target, extra = []) => ({ messages: [user('parent task'), tool('old-parent-tool'), result('old-parent-tool'), user('one more parent request'), parallel, user([
    ...ids.map(id => ({ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: id === target ? 'Fork started — that fork is you.' : "This is the parent's call, not yours." }] })), directive,
  ]), ...extra] });
  const key = windowIdentity(body(ids[0]), claude);
  assert.notEqual(key, windowIdentity(body(ids[1]), claude));
  assert.equal(key, windowIdentity(body(ids[0], [tool('child-read'), result('child-read'), user('Keep going')]), claude));
});

test('only protocol cache hints are volatile, including on nested tool-result content', () => {
  const item = tool('read');
  item.content[0].input.cache_control = { content: 'the user requested this literal argument' };
  const normalized = stableClaudeItem({ ...item, cache_control: {}, content: [{ ...item.content[0], cache_control: {} }] });
  assert.deepEqual(normalized, item);
  const nested = user([{ type: 'tool_result', tool_use_id: 'read', content: [{ type: 'text', text: 'OK', cache_control: {} }] }]);
  assert.deepEqual(stableClaudeItem(nested).content[0].content, [{ type: 'text', text: 'OK' }]);
});

test('recognized client continuations renew the upstream session exactly once per window', () => {
  const codex = { protocol: 'responses', session: 'parent' };
  const codexBody = n => ({ client_metadata: { 'x-codex-window-id': `thread:${n}` } });
  assert.equal(nativeWindowSession(codexBody(0), codex, digest), undefined);
  const first = nativeWindowSession(codexBody(1), codex, digest);
  assert.match(first, /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/);
  assert.equal(nativeWindowSession({ ...codexBody(1), input: [user('Another request')] }, codex, digest), first);
  assert.notEqual(nativeWindowSession(codexBody(2), codex, digest), first);
  const continuation = 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\n';
  const window = summary => ({ messages: [user([{ type: 'text', text: continuation + summary }])] });
  const initial = { messages: [user('Read the fixture'), tool('first')] };
  assert.equal(nativeWindowSession(initial, claude, digest), undefined);
  assert.equal(nativeWindowSession({ messages: [...initial.messages, user(continuation + 'quoted')] }, claude, digest), undefined);
  const continued = window('Progress A');
  const second = nativeWindowSession(continued, claude, digest);
  assert.ok(second);
  assert.equal(nativeWindowSession({ messages: [...continued.messages, tool('next'), result('next')] }, claude, digest), second);
  assert.notEqual(nativeWindowSession(window('Progress B'), claude, digest), second);
});

test('native summaries patch the selected provider and explicit backup only', () => {
  const patch = { items: [user('private saved summary')], session: 'new-window' };
  const native = { ...mark, native: true, directProvider: 'selected', backupModel: 'backup/model', patches: { selected: patch } };
  const ctx = { protocol: 'responses', state: {} };
  const input = [user('client history'), user(CODEX_COMPACT)];
  const routed = guard.onRequest({ model: 'selected/model', input, [MARKER]: native }, ctx);
  assert.equal(routed.model, 'backup/model');
  assert.deepEqual(routed.input, input);
  for (const id of ['backup', 'untouched', 'selected']) {
    const attempt = structuredClone(routed);
    guard.onProvider(attempt, { ...ctx, provider: { id, model: 'model' } });
    assert.deepEqual(attempt.input, id === 'untouched' ? input : patch.items);
    assert.equal(attempt.prompt_cache_key, id === 'untouched' ? undefined : patch.session);
  }
});
