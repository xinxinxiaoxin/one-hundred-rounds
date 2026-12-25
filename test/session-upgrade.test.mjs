import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { digest } from '../lib/state.mjs';
import { localFold } from '../lib/compact.mjs';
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
  return { attempt, count: marked[MARKER].patches[id]?.requests };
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

test('Pirten keeps a Claude worker handoff when its first tool identifies the branch', async () => {
  process.env.XDG_CONFIG_HOME = await mkdtemp(join(tmpdir(), 'pirten-fork-'));
  const hooks = await import('../counter.hooks.js?pirten-fork');
  const ctx = { protocol: 'anthropic', kind: 'subagent', session: 'fork', options: { localProviders: ['pirten'], localAt: 3 } };
  const pair = id => [
    { role: 'assistant', content: [{ type: 'tool_use', name: 'test', id, input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'OK' }] },
  ];
  const body = request(ctx.protocol, 'pirten/model', 'fork', 'parent');
  body.messages.push(...pair('parent1'), ...pair('parent2'), { role: 'user', content: 'Child task A' });
  const first = await deliver(hooks, body, ctx, 'pirten');
  assert.equal(first.count, 1);
  const next = await deliver(hooks, { ...body, messages: [...body.messages, ...pair('child1')] }, ctx, 'pirten');
  assert.equal(next.count, 2);
  assert.equal(sessionOf(next.attempt, ctx.protocol), sessionOf(first.attempt, ctx.protocol));
  assert.deepEqual(next.attempt.messages, [...first.attempt.messages, ...pair('child1')]);
});

async function seedPirtenWindow(body, ctx, pirten) {
  process.env.XDG_CONFIG_HOME = await mkdtemp(join(tmpdir(), 'round-guard-pirten-upgrade-'));
  const data = join(process.env.XDG_CONFIG_HOME, 'magpie', 'round-guard');
  await mkdir(data, { recursive: true });
  const windows = { [digest(windowIdentity(body, ctx))]: { providers: { pirten } } };
  const file = join(data, 'state.json');
  await writeFile(file, JSON.stringify({ windows }));
  return file;
}

test('Pirten honors the 0.1.13 count and opens a new conversation at the configured threshold', async () => {
  const ctx = { protocol: 'responses', session: 'upgrade', options: { localProviders: ['pirten'], localAt: 92 } };
  const body = request(ctx.protocol, 'pirten/model', 'original', 'parent');
  const pirten = { requests: 91, upstreamSession: 'existing-key', compact: { local: true, text: 'legacy summary', cut: 1 } };
  await seedPirtenWindow(body, ctx, pirten);
  const hooks = await import('../counter.hooks.js?upgrade-pirten');
  const { attempt, count } = await deliver(hooks, body, ctx, 'pirten');
  assert.equal(count, 1);
  assert.notEqual(attempt.prompt_cache_key, 'existing-key');
  assert.match(attempt.input[0].content, /本地交接摘要.*Task/s);
  assert.doesNotMatch(attempt.input[0].content, /legacy summary/);
});

test('Pirten replaces a legacy excerpt once and restores the same handoff after restart', async () => {
  const ctx = { protocol: 'responses', session: 'upgrade-016', options: { localProviders: ['pirten'], gatewayTimeoutMs: 30000 } };
  const body = request(ctx.protocol, 'pirten/model', 'existing', 'parent');
  body.input.push({ type: 'function_call', name: 'read', call_id: 'a', arguments: '{}' },
    { type: 'function_call_output', call_id: 'a', output: ' x'.repeat(240000) });
  const excerpt = localFold(body.input, ctx.protocol, 95, { cut: 0, through: 3, toolsOnly: true,
    textLimit: 192000, excerpts: [[[95990, 384010]]] });
  const pirten = { requests: 60, localAt: 95, threshold: 240000, excerpt };
  const file = await seedPirtenWindow(body, ctx, pirten);
  const hooks = await import('../counter.hooks.js?upgrade-pirten-016');
  const { attempt, count } = await deliver(hooks, body, ctx, 'pirten');
  assert.equal(count, 1);
  assert.notEqual(attempt.prompt_cache_key, body.prompt_cache_key);
  assert.equal(attempt.input.length, 1);
  assert.match(attempt.input[0].content, /omitted/);
  assert.doesNotMatch(await readFile(file, 'utf8'), /本地交接摘要|Task/);
  const restarted = await import('../counter.hooks.js?restart-pirten');
  body.input.push({ role: 'assistant', content: 'Done' }, { role: 'user', content: 'Verify' });
  const next = await deliver(restarted, body, ctx, 'pirten');
  assert.equal(next.count, 2);
  assert.equal(next.attempt.prompt_cache_key, attempt.prompt_cache_key);
  assert.deepEqual(next.attempt.input, [...attempt.input, ...body.input.slice(-2)]);
});

test('0.1.7 group reservations survive an upgrade with only incremental history', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [] }));
  process.env.XDG_CONFIG_HOME = await mkdtemp(join(tmpdir(), 'round-guard-upgrade-group-'));
  const data = join(process.env.XDG_CONFIG_HOME, 'magpie', 'round-guard');
  await mkdir(data, { recursive: true });
  const ctx = { protocol: 'responses', session: 'resume-group', options };
  const body = request(ctx.protocol, 'group/work', ctx.session, 'parent');
  const chosen = { requests: 90, pending: 6, upstreamSession: 'previous' };
  const windows = { [digest(windowIdentity(body, ctx))]: { requests: 96, providers: { chosen } } };
  await writeFile(join(data, 'state.json'), JSON.stringify({ windows }));
  const hooks = await import('../counter.hooks.js?upgrade-group');
  for (let round = 97; round <= 99; round++) {
    const { count, attempt } = await deliver(hooks, body, ctx);
    assert.equal(count, round);
    assert.equal(attempt.prompt_cache_key, chosen.upstreamSession);
  }
  const next = await deliver(hooks, body, ctx);
  assert.equal(next.count, 1);
  assert.notEqual(next.attempt.prompt_cache_key, chosen.upstreamSession);
});

test('two saved backup 403s cannot trigger a fold before request 100', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    assert.ok(url.endsWith('/v1/models'));
    return Response.json({ data: [{ id: 'chosen/model', context_window: 200000 }] });
  });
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
  assert.equal(count, 97);
  assert.deepEqual(attempt.input, body.input);
  assert.equal(attempt.input.at(-1).content, 'Continue');
  const restarted = await import('../counter.hooks.js?resumed-again');
  const next = await deliver(restarted, body, ctx);
  assert.equal(next.count, count + 1);
  assert.deepEqual(next.attempt.input, attempt.input);
  assert.equal((await deliver(restarted, body, ctx)).count, 99);
  assert.match(JSON.stringify((await deliver(restarted, body, ctx)).attempt.input), /Earlier conversation records/);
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

test('an old 97 cut expires on upgrade, a new 100 cut survives restart', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'round-guard-old-cut-'));
  process.env.XDG_CONFIG_HOME = folder;
  const data = join(folder, 'magpie', 'round-guard');
  await mkdir(data, { recursive: true });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [] }));
  const ctx = { protocol: 'responses', session: 'legacy-cut', options: { ...options, fallbackAt: 97 } };
  const body = request(ctx.protocol, 'chosen/model', ctx.session, 'parent');
  for (let i = 0; i < 96; i++) body.input.push({ role: 'assistant', content: String(i) }, { role: 'user', content: 'Next' });
  const chosen = { requests: 25, upstreamSession: 'saved', compact: localFold(body.input, ctx.protocol) };
  const windows = { [digest(windowIdentity(body, ctx))]: { providers: { chosen } } };
  await writeFile(join(data, 'state.json'), JSON.stringify({ windows }));
  const hooks = await import('../counter.hooks.js?old-cut');
  for (let i = 97; i < 100; i++) {
    const { attempt, count } = await deliver(hooks, body, ctx);
    assert.equal(count, i);
    assert.deepEqual(attempt.input, body.input);
  }
  const atLimit = await deliver(hooks, body, ctx);
  assert.match(JSON.stringify(atLimit.attempt.input), /Earlier conversation records/);
  const restarted = await import('../counter.hooks.js?new-cut');
  const next = await deliver(restarted, body, ctx);
  assert.equal(next.count, atLimit.count + 1);
  assert.deepEqual(next.attempt.input, atLimit.attempt.input);
});

test('the first request after upgrading migrates an explicit Codex window and its count exactly once', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'round-guard-window-migration-'));
  process.env.XDG_CONFIG_HOME = folder;
  const data = join(folder, 'magpie', 'round-guard');
  await mkdir(data, { recursive: true });
  const ctx = { protocol: 'responses', session: 'migration', options, agent: 'codex' };
  const body = request('responses', 'chosen/model', ctx.session, 'parent');
  const oldKey = digest(['codex', 'responses', body.model, 'migration-parent', '', 'migration-parent:0', '', '', body.input]);
  const chosen = { upstreamSession: 'prior-session', requests: 70 };
  const file = join(data, 'state.json');
  await writeFile(file, JSON.stringify({ windows: { [oldKey]: { providers: { chosen } } } }));
  const hooks = await import('../counter.hooks.js?explicit-window-migration');
  const first = await deliver(hooks, body, ctx);
  assert.equal(first.count, 71);
  assert.equal(first.attempt.prompt_cache_key, 'prior-session');
  assert.deepEqual(Object.keys(JSON.parse(await readFile(file, 'utf8')).windows), [digest(windowIdentity(body, ctx))]);
  const next = await deliver(hooks, { ...body, input: 'Next', previous_response_id: 'resp_71' }, ctx);
  assert.equal(next.count, 72);
});

test('incremental Responses count by explicit window and keep the server continuation at rollover', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [] }));
  const hooks = await import('../counter.hooks.js?incremental');
  for (const model of ['chosen/model', 'group/work']) {
    const ctx = { protocol: 'responses', session: 'incremental', options: { ...options, roundLimit: 3, fallbackAt: 5 } };
    const body = request('responses', model, ctx.session, 'a');
    const first = await deliver(hooks, body, ctx);
    const session = first.attempt.prompt_cache_key;
    for (let i = 1; i <= 99; i++) {
      const input = 'Continue ' + i;
      const delta = { ...body, input, previous_response_id: 'resp_' + i };
      const { attempt, count } = await deliver(hooks, delta, ctx);
      assert.equal(count, i < 99 ? i + 1 : 1);
      assert.equal(attempt.prompt_cache_key === session, i < 99);
      assert.equal(attempt.previous_response_id, delta.previous_response_id);
      assert.equal(attempt.input, input);
    }
  }
});

test('a partially written counter entry cannot suppress the handoff fallback', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'round-guard-missing-'));
  process.env.XDG_CONFIG_HOME = folder;
  const data = join(folder, 'magpie', 'round-guard');
  await mkdir(data, { recursive: true });
  const ctx = { protocol: 'responses', session: 'missing-count', options };
  const cases = ['chosen/model', 'group/work'].map(model => request(ctx.protocol, model, ctx.session, 'parent'));
  const windows = {};
  for (const body of cases) {
    for (let i = 0; i < 99; i++) body.input.push({ role: 'assistant', content: String(i) }, { role: 'user', content: 'Next' });
    windows[digest(windowIdentity(body, ctx))] = { providers: { chosen: { upstreamSession: 'old' } } };
  }
  await writeFile(join(data, 'state.json'), JSON.stringify({ windows }));
  const hooks = await import('../counter.hooks.js?missing-count');
  for (const body of cases) {
    const { attempt, count } = await deliver(hooks, body, ctx);
    assert.ok(count < 95);
    assert.notEqual(attempt.prompt_cache_key, 'old');
    assert.match(JSON.stringify(attempt.input), /Earlier conversation records/);
  }
});

test('an unreadable counter file leaves the original intact while the task continues locally', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'round-guard-degraded-'));
  process.env.XDG_CONFIG_HOME = folder;
  const data = join(folder, 'magpie', 'round-guard');
  await mkdir(data, { recursive: true });
  const file = join(data, 'state.json');
  const broken = '{"windows":{"private historical text';
  await writeFile(file, broken);
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')));
  t.mock.method(globalThis, 'fetch', () => assert.fail('No model calls during a state outage'));
  const hooks = await import('../counter.hooks.js?degraded');
  const ctx = { protocol: 'responses', options: { ...options, backupModel: 'other/model' } };
  const body = request('responses', 'chosen/model', 'read-error', 'parent');
  for (let i = 0; i < 99; i++) body.input.push({ role: 'assistant', content: String(i) }, { role: 'user', content: 'Next' });
  const marked = await hooks.onRequest(body, ctx);
  const mw = { ...ctx, state: {}, provider: { id: 'chosen' } };
  const attempt = structuredClone(marked || body);
  guard.onRequest(attempt, mw);
  guard.onProvider(attempt, mw);
  assert.match(JSON.stringify(attempt.input), /Earlier conversation records/);
  assert.notEqual(attempt.prompt_cache_key, body.prompt_cache_key);
  assert.equal(await readFile(file, 'utf8'), broken);
  assert.ok(warnings.length);
  assert.doesNotMatch(warnings.join(' '), /private historical text/);
  await writeFile(file, '{"windows":{}}');
  const short = request('responses', 'chosen/model', 'read-error', 'parent');
  assert.equal((await deliver(hooks, short, ctx)).count, 1);
});
