import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { digest } from '../lib/state.mjs';
import { MARKER, windowIdentity } from '../lib/policy.js';
import * as guard from '../guard.middleware.js';

const directory = await mkdtemp(join(tmpdir(), 'round-guard-upgrade-'));
process.env.XDG_CONFIG_HOME = directory;
const options = { providers: ['chosen', 'other'], gatewayTimeoutMs: 1000 };

function sessionOf(request, protocol) {
  return protocol === 'responses' ? request.prompt_cache_key : JSON.parse(request.metadata.user_id).session_id;
}

async function deliver(hooks, body, ctx, id = 'chosen') {
  const marked = await hooks.onRequest(body, ctx);
  const attempt = structuredClone(marked);
  const mw = { ...ctx, state: {}, provider: { id, model: 'model' }, status: 200 };
  guard.onRequest(attempt, mw);
  guard.onProvider(attempt, mw);
  const reply = { usage: { total_tokens: 10, input_tokens: 8 } };
  guard.onResponse(reply, mw);
  await hooks.onResponse(reply, { ...ctx, request: marked, success: true });
  return { attempt, count: reply.usage[MARKER]?.requests };
}

function request(protocol, model, shared, branch) {
  if (protocol === 'responses') {
    return { model, prompt_cache_key: shared, input: [{ role: 'user', content: 'Task' }], client_metadata: {
      thread_id: `${shared}-${branch}`, 'x-codex-window-id': `${shared}-${branch}:0`,
    } };
  }
  const messages = [{ role: 'user', content: 'Task' }];
  if (branch !== 'parent') {
    const directive = '<fork-boilerplate>\nYou are a worker fork.\n</fork-boilerplate>\n\nYour directive: Read the fixture.';
    messages.push({ role: 'assistant', content: ['a', 'b'].map(id => ({ type: 'tool_use', name: 'Agent', id, input: {} })) }, {
      role: 'user', content: [
        ...['a', 'b'].map(id => ({ type: 'tool_result', tool_use_id: id, content: id === branch ? 'Fork started, that fork is you.' : 'Other fork.' })),
        { type: 'text', text: directive },
      ],
    });
  }
  return { model, messages, metadata: { user_id: JSON.stringify({ device_id: 'fixture-device', session_id: shared }) } };
}

test('direct and group requests keep the parent and sibling windows isolated on both protocols', async () => {
  const hooks = await import('../counter.hooks.js?isolation');
  for (const protocol of ['responses', 'anthropic']) {
    for (const model of ['chosen/model', 'group/work']) {
      const shared = `shared-${protocol}-${model}`;
      const sessions = new Set();
      for (const branch of ['parent', 'a', 'b']) {
        const ctx = { protocol, session: shared, options, kind: branch === 'parent' ? '' : 'subagent' };
        const body = request(protocol, model, shared, branch);
        const { attempt, count } = await deliver(hooks, body, ctx);
        const upstream = sessionOf(attempt, protocol);
        assert.notEqual(upstream, shared);
        assert.ok(!sessions.has(upstream));
        sessions.add(upstream);
        const next = await deliver(hooks, body, ctx);
        assert.equal(sessionOf(next.attempt, protocol), upstream);
        assert.equal(next.count, count + 1);
        if (model === 'group/work') {
          const alternate = await deliver(hooks, body, ctx, 'other');
          assert.notEqual(sessionOf(alternate.attempt, protocol), upstream);
          const untouched = await deliver(hooks, body, ctx, 'unselected');
          assert.equal(sessionOf(untouched.attempt, protocol), shared);
        }
      }
    }
  }
});

test('continuing immediately after two saved 403s uses local folding without a third summary request', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'round-guard-denied-'));
  process.env.XDG_CONFIG_HOME = folder;
  const data = join(folder, 'magpie', 'round-guard');
  await mkdir(data, { recursive: true });
  const ctx = { protocol: 'responses', session: 'resume', options: { ...options, backupModel: 'chosen/model' } };
  const body = request(ctx.protocol, 'chosen/model', ctx.session, 'parent');
  for (let i = 0; i < 96; i++) body.input.push({ role: 'assistant', content: `Step ${i}` }, { role: 'user', content: 'Continue' });
  const chosen = { requests: 96, summaryModel: body.model, failures: 2, errorAt: Date.now(), error: '摘要失败 (403) client_not_allowed' };
  const windows = { [digest(windowIdentity(body, ctx))]: { providers: { chosen }, seenAt: Date.now() } };
  await writeFile(join(data, 'state.json'), JSON.stringify({ windows }));
  const hooks = await import('../counter.hooks.js?resume');
  const { attempt, count } = await deliver(hooks, body, ctx);
  assert.ok(count < 95);
  assert.equal(attempt.input.at(-1).content, 'Continue');
  const restarted = await import('../counter.hooks.js?resumed-again');
  const next = await deliver(restarted, body, ctx);
  assert.equal(next.count, count + 1);
  assert.deepEqual(next.attempt.input, attempt.input);
});

test('saved summaries keep their progress and acquire a persistent session when upgrading from 0.1.0', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'round-guard-old-summary-'));
  process.env.XDG_CONFIG_HOME = folder;
  const data = join(folder, 'magpie', 'round-guard');
  await mkdir(data, { recursive: true });
  const windows = {};
  const cases = [];
  for (const protocol of ['responses', 'anthropic']) {
    for (const model of ['chosen/model', 'group/work']) {
      for (const existing of ['', 'already-rotated']) {
        const shared = `pre-upgrade-${protocol}-${model}-${existing}`;
        const ctx = { protocol, model, session: shared, options };
        const body = request(protocol, model, shared, 'parent');
        const items = body.input || body.messages;
        for (let i = 0; i < 97; i++) items.push({ role: 'assistant', content: `Step ${i}` }, { role: 'user', content: 'Continue' });
        const cut = items.length - 12;
        const state = { requests: 7, model: 'chosen/model', compact: { cut, prefix: digest(items.slice(0, cut)), text: 'Saved work' } };
        if (existing) state.upstreamSession = existing;
        windows[digest(windowIdentity(body, ctx))] = { requests: 97, seenAt: Date.now(), providers: { chosen: state } };
        cases.push({ body, ctx, existing, shared });
      }
    }
  }
  await writeFile(join(data, 'state.json'), JSON.stringify({ windows }));
  const hooks = await import('../counter.hooks.js?upgrade');
  const afterRestart = [];
  for (const { body, ctx, existing, shared } of cases) {
    const { attempt, count } = await deliver(hooks, body, ctx);
    const upstream = sessionOf(attempt, ctx.protocol);
    if (existing) assert.equal(upstream, existing);
    assert.notEqual(upstream, shared);
    assert.equal(count, 8);
    assert.match((attempt.input || attempt.messages)[0].content, /Saved work/);
    afterRestart.push({ body, ctx, upstream });
  }
  const restarted = await import('../counter.hooks.js?restart');
  for (const { body, ctx, upstream } of afterRestart) {
    const { attempt, count } = await deliver(restarted, body, ctx);
    assert.equal(sessionOf(attempt, ctx.protocol), upstream);
    assert.equal(count, 9);
  }
});
