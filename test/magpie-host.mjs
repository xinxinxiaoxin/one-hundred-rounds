import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, writeFile, readFile, readdir } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));
const pluginRoot = process.env.ROUND_GUARD_PLUGIN || root;
const magpie = process.env.ROUND_GUARD_MAGPIE || path.join(process.env.LOCALAPPDATA, 'Programs/magpie/magpie.exe');
async function installedBun() {
  const folder = path.join(process.env.USERPROFILE, '.cache/magpie/bun');
  const versions = (await readdir(folder)).filter(name => /^\d+\.\d+\.\d+$/.test(name));
  for (const version of versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))) {
    const files = await readdir(path.join(folder, version));
    if (files.includes('magpie-bun.exe')) return path.join(folder, version, 'magpie-bun.exe');
  }
  throw new Error('Set ROUND_GUARD_BUN to the Magpie Bun executable.');
}
const bun = process.env.ROUND_GUARD_BUN || await installedBun();
const captures = [];
const sessionCounts = new Map();
let rejectedAtLimit = 0;
let summaryFailureStatus = 0;
let waitForSummary;
let clientHandler;

function sendResponse(res, body, text, stream) {
  const item = { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
  const result = { id: `resp_${randomUUID()}`, object: 'response', status: 'completed', model: body.model, output: [item], usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 } };
  if (!stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(result));
  }
  const events = [
    { type: 'response.created', response: { ...result, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: result },
  ];
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
}

const upstream = http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'model', object: 'model' }] }));
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    captures.push({ body, path: req.url, headers: req.headers });
    assert.equal(body._magpie_round_guard, undefined, '插件内部标记不得发给供应商');
    const summary = body.instructions?.includes('Summarize this coding conversation');
    if (summary && waitForSummary) await waitForSummary();
    let session = body.prompt_cache_key;
    if (body.metadata?.user_id) {
      try { session = JSON.parse(body.metadata.user_id).session_id; } catch {}
    }
    const key = `${req.url}/${body.model}/${session}`;
    if (session && !summary) sessionCounts.set(key, (sessionCounts.get(key) || 0) + 1);
    const exhausted = session && !summary && sessionCounts.get(key) > 100;
    if (exhausted) rejectedAtLimit++;
    const limit = exhausted || JSON.stringify(body.input || body.messages).includes('FIXTURE_LIMIT_ERROR');
    if (summary && summaryFailureStatus === 403) {
      res.writeHead(403, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { code: 'client_not_allowed', message: 'Interactive clients only' } }));
    }
    if (limit || (summary && summaryFailureStatus === 400)) {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { type: 'invalid_request_error', code: 'session_limit', message: 'This session has reached the limit of 100 requests. Please compact your conversation.' } }));
    }
    if (!summary && clientHandler && await clientHandler(req, res, body)) return;
    if (req.url.includes('/messages')) {
      const message = { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 5 } };
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const events = [
          { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
          { type: 'message_stop' },
        ];
        return res.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(message));
    }
    if (req.url.includes('/chat/completions')) {
      const message = { role: 'assistant', content: 'OK' };
      const result = { id: `chatcmpl_${randomUUID()}`, object: 'chat.completion', created: 1, model: body.model, choices: [{ index: 0, message, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } };
      if (!body.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(result));
      }
      const chunk = { id: result.id, object: 'chat.completion.chunk', created: 1, model: body.model };
      const chunks = [{ ...chunk, choices: [{ index: 0, delta: message, finish_reason: null }] }, { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }];
      if (body.stream_options?.include_usage) chunks.push({ ...chunk, choices: [], usage: result.usage });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return res.end(chunks.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n');
    }
    sendResponse(res, body, summary ? '任务仍在进行。已读取文件，保留待完成步骤。SUMMARY_OK' : 'OK', body.stream);
  } catch (error) { res.writeHead(500); res.end(error.message); }
});
const listen = async server => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
};
const freePort = async () => {
  const server = http.createServer();
  const port = await listen(server);
  await new Promise(resolve => server.close(resolve));
  return port;
};

await mkdir(path.join(root, '.sandbox'), { recursive: true });
const directory = await mkdtemp(path.join(root, '.sandbox/host-'));
const config = path.join(directory, 'config/magpie');
const testHome = path.join(directory, 'home');
const port = await freePort();
const webPort = await freePort();
const upstreamPort = await listen(upstream);
const env = {
  SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, SystemDrive: process.env.SystemDrive,
  COMSPEC: process.env.COMSPEC, PATH: path.join(process.env.SystemRoot, 'System32'),
  HOME: testHome, USERPROFILE: testHome, LOCALAPPDATA: path.join(testHome, 'Local'), APPDATA: path.join(testHome, 'Roaming'),
  TEMP: directory, TMP: directory, XDG_CONFIG_HOME: path.dirname(config),
  XDG_CACHE_HOME: path.join(directory, 'cache'), XDG_DATA_HOME: path.join(directory, 'data'), XDG_STATE_HOME: path.join(directory, 'state'),
  MAGPIE_BUN: bun, MAGPIE_ADDR: `127.0.0.1:${port}`, MAGPIE_PLUGIN_MARKET: 'off', DO_NOT_TRACK: '1', MAGPIE_WEB_KEY: randomUUID(),
};
const cli = async (...args) => (await promisify(execFile)(magpie, args, { cwd: directory, env, windowsHide: true, timeout: 45000 })).stdout;
const json = (file, value) => writeFile(file, JSON.stringify(value));
let gateway;
let log = '';
const base = `http://127.0.0.1:${port}`;

async function waitUntil(check, message) {
  const deadline = Date.now() + 3000;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, message);
    await delay(10);
  }
}

async function ask(protocol, model, items, session, stream = false) {
  const body = protocol === 'chat'
    ? { model, messages: items, stream, max_tokens: 1024, prompt_cache_key: session }
    : protocol === 'responses'
    ? { model, input: items, stream, prompt_cache_key: session }
    : { model, messages: items, stream, max_tokens: 1024, metadata: { user_id: JSON.stringify({ device_id: 'fixture', session_id: session }) } };
  const endpoint = { chat: 'chat/completions', responses: 'responses', anthropic: 'messages' }[protocol];
  const agent = { chat: 'antigravity', responses: 'codex', anthropic: 'claude' }[protocol];
  const response = await fetch(`${base}/v1/${endpoint}`, {
    method: 'POST', headers: {
      'content-type': 'application/json', authorization: `Bearer magpie-${agent}`, 'user-agent': `fixture-${agent}/1.0`,
      ...(session ? { 'x-magpie-session': session } : {}),
    }, body: JSON.stringify(body), signal: AbortSignal.timeout(40000),
  });
  const raw = await response.text();
  if (!stream || response.status >= 400) return { status: response.status, body: JSON.parse(raw) };
  const events = raw.split('\n').filter(line => line.startsWith('data: ') && line !== 'data: [DONE]').map(line => JSON.parse(line.slice(6)));
  if (protocol === 'chat') return { status: response.status, body: events.findLast(event => event.usage) || {}, events };
  return { status: response.status, body: events.find(event => event.type === 'response.completed')?.response || events.find(event => event.type === 'message_start')?.message, events };
}

try {
  for (const dir of [config, testHome, env.LOCALAPPDATA, env.APPDATA]) await mkdir(dir, { recursive: true });
  await json(path.join(config, 'settings.json'), { sessionReads: { asked: true, all: false, agents: {} } });
  const groups = [
    { id: 'protected', name: 'Protected group', members: ['selected/model'], routing: 'order', context: 200000 },
    { id: 'mixed', name: 'Mixed group', members: ['selected/model', 'untouched/model'], routing: 'rotate', affinity: 'off', context: 200000 },
    { id: 'mixedchat', name: 'Mixed Chat group', members: ['chatselected/model', 'chatuntouched/model'], routing: 'rotate', affinity: 'off', context: 200000 },
  ];
  const providers = ['selected', 'untouched', 'backup', 'chatselected', 'chatuntouched'].map(id => {
    const prefix = id.endsWith('untouched') ? '/untouched' : '';
    const url = `http://127.0.0.1:${upstreamPort}${prefix}/v1`;
    return {
      id, name: id, key: 'fixture-only', responses: url, anthropic: url,
      models: ['model'], contexts: { model: 200000 }, passErrors: true,
      ...(id.startsWith('chat') ? { chat: url, baseAPI: 'chat' } : {}),
    };
  });
  await json(path.join(config, 'providers.json'), { groups, providers });
  assert.ok((await cli('data')).includes(config), '独立配置目录未生效');
  const pluginSettings = { plugins: [{ spec: pluginRoot, options: {
    enabled: true, providers: ['selected', 'chatselected'], roundLimit: 95, fallbackAt: 97, backupModel: 'backup/model',
    gatewayTimeoutMs: Number(process.env.ROUND_GUARD_HOOK_BUDGET || 30000),
  } }] };
  await json(path.join(config, 'plugins.json'), pluginSettings);
  gateway = spawn(magpie, ['serve', `--web=127.0.0.1:${webPort}`], { cwd: directory, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [gateway.stdout, gateway.stderr]) stream.on('data', chunk => { log = (log + chunk).slice(-15000); });
  for (let i = 0; i < 150; i++) {
    try { await fetch(`${base}/api/hello`, { signal: AbortSignal.timeout(200) }); break; } catch { await delay(100); }
    assert.equal(gateway.exitCode, null, log);
  }
  const models = await (await fetch(`${base}/v1/models`)).json();
  assert.equal(models.data.find(row => row.id === 'selected/model')?.context_window, 200000, JSON.stringify(models));
  // Test degraded mode before Bun has cached a valid counter file.
  const stateFile = path.join(config, 'round-guard/state.json');
  await mkdir(path.dirname(stateFile), { recursive: true });
  await writeFile(stateFile, '{"windows":');
  const inherited = [{ role: 'user', content: 'Resume this long task.' }];
  for (let i = 0; i < 96; i++) inherited.push({ role: 'assistant', content: `Step ${i}` }, { role: 'user', content: 'Continue.' });
  for (const protocol of ['responses', 'anthropic', 'chat']) {
    const before = captures.length;
    for (let i = 0; i < 2; i++) {
      const result = await ask(protocol, 'group/mixed', inherited, 'degraded-' + protocol, true);
      assert.equal(result.status, 200);
    }
    const attempts = captures.slice(before);
    assert.equal(attempts.length, 2);
    const chosen = attempts.find(row => !row.path.startsWith('/untouched')).body;
    const untouched = attempts.find(row => row.path.startsWith('/untouched')).body;
    assert.match(JSON.stringify(chosen), /Earlier conversation records/);
    assert.doesNotMatch(JSON.stringify(untouched), /Earlier conversation records/);
    const session = protocol === 'anthropic' ? JSON.parse(chosen.metadata.user_id).session_id : chosen.prompt_cache_key;
    assert.ok(session && session !== 'degraded-' + protocol);
  }
  assert.equal(await readFile(stateFile, 'utf8'), '{"windows":');
  await json(stateFile, { windows: {} });
  console.log('PASS 状态文件损坏时，三种协议仍按组选中成员本地折叠');
  // Exercise the limiter through a provider outside the plugin selection.
  for (let count = 1; count <= 101; count++) {
    const plain = await ask('responses', 'untouched/model', [{ role: 'user', content: 'control' }], 'limit-control');
    assert.equal(plain.status, count <= 100 ? 200 : 400, `unprotected request ${count}`);
  }
  assert.equal(rejectedAtLimit, 1);
  for (const protocol of ['responses', 'anthropic']) {
    const session = `fixture-${protocol}`;
    const items = [{ role: 'user', content: 'Read the files and continue the assigned task.' }];
    let at95;
    const forwardedWindows = new Set();
    let lastKey;
    for (let count = 1; count <= 200; count++) {
      const before = captures.length;
      const result = await ask(protocol, 'selected/model', items, session, count >= 95);
      assert.equal(result.status, 200, JSON.stringify(result));
      const upstreamBody = captures.at(-1).body;
      const upstreamKey = protocol === 'responses' ? upstreamBody.prompt_cache_key : JSON.parse(upstreamBody.metadata.user_id).session_id;
      assert.ok(upstreamKey);
      if (lastKey && lastKey !== upstreamKey) {
        assert.ok(captures.slice(before).some(row => row.body.instructions?.includes('Summarize this coding conversation')), '上游窗口只能在摘要成功后更新');
      }
      lastKey = upstreamKey;
      forwardedWindows.add(upstreamKey);
      if (count === 95) {
        at95 = result.body.usage;
        assert.ok((protocol === 'responses' ? at95.total_tokens : at95.input_tokens) > 200000, JSON.stringify(at95));
      }
      if (count >= 97) {
        const delivered = captures.at(-1).body;
        assert.ok(JSON.stringify(delivered).includes('SUMMARY_OK'), `第${count}次没有应用摘要`);
        assert.ok((delivered.input || delivered.messages).length < 200, '旧历史没有在下一周期再次压短');
      }
      if (protocol === 'responses') {
        items.push({ type: 'function_call', call_id: `call_${count}`, name: 'read_file', arguments: '{}' }, { type: 'function_call_output', call_id: `call_${count}`, output: `read ${count}` });
      } else {
        items.push({ role: 'assistant', content: [{ type: 'tool_use', id: `call_${count}`, name: 'read_file', input: {} }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: `call_${count}`, content: `read ${count}` }] });
      }
    }
    assert.ok(forwardedWindows.size >= 3, `${protocol} 未完成两次窗口切换`);
    const summaries = captures.filter(row => row.body.instructions?.includes('Summarize this coding conversation'));
    assert.ok(summaries.length > 0);
    console.log(`PASS ${protocol}: 95轮信号、97轮摘要、200轮连续续接`);
    const result = await ask(protocol, 'untouched/model', items, `other-${protocol}`, false);
    assert.equal(result.status, 200);
    assert.equal(result.body.usage.input_tokens, 100);
    assert.ok(JSON.stringify(captures.at(-1).body).includes('read 200'));
    assert.ok(!JSON.stringify(captures.at(-1).body).includes('SUMMARY_OK'));
    console.log(`PASS ${protocol}: 未勾选供应商保留原始请求和用量`);
    const error = await ask(protocol, 'selected/model', [{ role: 'user', content: 'FIXTURE_LIMIT_ERROR' }], `error-${protocol}`);
    assert.equal(error.status, 400);
    if (protocol === 'anthropic') assert.equal(error.body.error.code, 'context_length_exceeded', JSON.stringify(error));
    else assert.ok(error.body.error.message.includes('100 requests'), JSON.stringify(error));
    console.log(`PASS ${protocol}: ${protocol === 'anthropic' ? '100次错误转为客户端上下文错误' : '100次错误保留原始诊断'}`);
  }
  assert.equal(rejectedAtLimit, 1, '摘要后仍沿用已耗尽的上游会话标识');
  console.log('PASS 上游按会话累计100次限制，两协议均完成200次续跑');
  const { runChat } = await import('./chat-host.mjs');
  await runChat({ ask, captures });
  const compactHistory = [{ role: 'user', content: 'native reuse task' }];
  for (let i = 0; i < 96; i++) compactHistory.push({ role: 'assistant', content: `step ${i}` }, { role: 'user', content: 'Continue' });
  const compacted = await ask('responses', 'selected/model', compactHistory, 'native-reuse');
  assert.equal(compacted.status, 200);
  const native = await ask('responses', 'selected/model', [...compactHistory, { role: 'user', content: 'You are performing a CONTEXT CHECKPOINT COMPACTION.' }], 'native-reuse');
  assert.equal(native.status, 200);
  assert.ok(captures.at(-1).body.input.length < 20, '原生压缩恢复了完整旧历史');
  assert.ok(JSON.stringify(captures.at(-1).body.input).includes('SUMMARY_OK'));
  console.log('PASS 原生压缩复用插件摘要');
  const state = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.ok(Object.values(state.windows).some(window => window.providers.selected?.compact));
  const usage = (await readFile(path.join(config, 'usage.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(usage.every(row => (row.in || 0) <= 100), '喜鹊账单记录含控制用量');
  console.log('PASS 摘要持久化、喜鹊用量保留真实值');
  const oldHistory = [{ role: 'user', content: 'group task' }];
  for (let index = 0; index < 90; index++) oldHistory.push({ role: 'assistant', content: `completed ${index}` }, { role: 'user', content: `continue ${index}` });
  for (const pending of [false, true]) {
    const session = pending ? 'group-pending' : 'group-ready';
    const before = captures.length;
    const gate = Promise.withResolvers();
    if (pending) waitForSummary = () => gate.promise;
    for (let round = 91; round <= 100; round++) {
      const result = await ask('responses', 'group/protected', oldHistory, session);
      assert.equal(result.status, 200, JSON.stringify(result));
      if (round === 96) {
        // Control when the next turn arrives relative to the asynchronous summary.
        await waitUntil(() => captures.slice(before).some(row => row.body.instructions?.includes('Summarize this coding conversation')), '路由组备用摘要未启动');
        if (!pending) await waitUntil(async () => {
          const { windows } = JSON.parse(await readFile(stateFile, 'utf8'));
          return Object.entries(windows).some(([key, window]) => !state.windows[key] && window.providers.selected?.compact?.text?.includes('SUMMARY_OK'));
        }, '路由组备用摘要未保存');
      }
      if (round >= 97) {
        const expected = pending ? 'Earlier conversation records' : 'SUMMARY_OK';
        assert.ok(JSON.stringify(captures.at(-1).body.input).includes(expected), session);
      }
    }
    waitForSummary = undefined;
    gate.resolve();
  }
  console.log('PASS 路由组按实际供应商应用已就绪的摘要，摘要未就绪时立即本地折叠');
  const longHistory = [...oldHistory];
  for (let index = 0; index < 8; index++) longHistory.push({ role: 'assistant', content: `extra ${index}` }, { role: 'user', content: `next ${index}` });
  if (process.env.ROUND_GUARD_SLOW === '1') {
    waitForSummary = () => delay(Number(process.env.ROUND_GUARD_HOOK_BUDGET || 30000) < 3000 ? 1500 : 27000);
    const before = captures.length;
    const pending = await ask('responses', 'selected/model', longHistory, 'slow-summary');
    assert.equal(pending.status, 200, JSON.stringify(pending));
    const local = captures.at(-1).body;
    assert.ok(JSON.stringify(local.input).includes('Earlier conversation records'));
    const resumed = await ask('responses', 'selected/model', longHistory, 'slow-summary');
    assert.equal(resumed.status, 200, JSON.stringify(resumed));
    assert.equal(captures.slice(before).filter(row => row.body.instructions?.includes('Summarize this coding conversation')).length, 1);
    assert.equal(captures.at(-1).body.prompt_cache_key, local.prompt_cache_key);
    assert.deepEqual(captures.at(-1).body.input, local.input);
    waitForSummary = undefined;
    console.log('PASS 慢摘要在本次请求中转为本地折叠，后续沿用同一个窗口');
  }
  summaryFailureStatus = 400;
  const beforeFailure = captures.length;
  const firstFailure = await ask('responses', 'selected/model', longHistory, 'summary-failure');
  const secondFailure = await ask('responses', 'selected/model', longHistory, 'summary-failure');
  assert.equal(firstFailure.status, 200);
  assert.equal(secondFailure.status, 200);
  const recovery = captures.slice(beforeFailure);
  assert.equal(recovery.filter(row => row.body.instructions?.includes('Summarize this coding conversation')).length, 1);
  assert.equal(recovery.length, 3);
  assert.ok(recovery.slice(1).every(row => JSON.stringify(row.body.input).includes('Earlier conversation records')));
  assert.equal(recovery[1].body.prompt_cache_key, recovery[2].body.prompt_cache_key);
  console.log('PASS 备用摘要失败时当次本地折叠，同窗口继续时没有重试摘要');
  summaryFailureStatus = 403;
  const denied = await ask('responses', 'selected/model', longHistory, 'backup-denied', true);
  assert.equal(denied.status, 200, JSON.stringify(denied));
  assert.ok(JSON.stringify(captures.at(-1).body.input).includes('Earlier conversation records'));
  console.log('PASS 备用模型 403 后同一次请求本地折叠');
  pluginSettings.plugins[0].options.backupModel = '';
  await json(path.join(config, 'plugins.json'), pluginSettings);
  await delay(1500);
  for (const protocol of ['responses', 'anthropic', 'chat']) {
    const session = `local-${protocol}`;
    const before = captures.length;
    const plain = await ask(protocol, 'selected/model', oldHistory, session, true);
    const folded = await ask(protocol, 'selected/model', longHistory, session, true);
    assert.equal(plain.status, 200);
    assert.equal(folded.status, 200, JSON.stringify(folded));
    assert.equal(captures.length - before, 2, 'Unexpected extra upstream call');
    const beforeUA = captures[before].headers['user-agent'];
    const afterUA = captures.at(-1).headers['user-agent'];
    assert.ok(beforeUA?.startsWith('fixture-'));
    assert.equal(afterUA, beforeUA);
    const upstream = captures.at(-1).body;
    const delivered = upstream.input || upstream.messages;
    assert.ok(JSON.stringify(delivered).includes('Earlier conversation records'));
    assert.ok(delivered.filter(item => item.role === 'assistant').length < 95);
    const continued = await ask(protocol, 'selected/model', [...longHistory, { role: 'assistant', content: 'Finished step' }, { role: 'user', content: 'Continue' }], session, true);
    assert.equal(continued.status, 200);
    assert.equal(captures.length - before, 3);
    assert.equal(captures.at(-1).headers['user-agent'], beforeUA);
    assert.ok(JSON.stringify(captures.at(-1).body).includes('Finished step'));
    console.log(`PASS ${protocol} 本地折叠无额外模型请求，模拟上游 UA ${beforeUA} → ${afterUA}`);
  }
  summaryFailureStatus = 0;
  const { runMixed } = await import('./mixed-host.mjs');
  await runMixed({ ask, captures });
  if (process.env.ROUND_GUARD_CODEX === '1') {
    const { runCodex } = await import('./codex-client.mjs');
    await runCodex({ directory, base, env, setHandler: handler => { clientHandler = handler; } });
    clientHandler = undefined;
  }
  if (process.env.ROUND_GUARD_CLAUDE === '1') {
    const { runClaude } = await import('./claude-client.mjs');
    await runClaude({ directory, base, env, setHandler: handler => { clientHandler = handler; } });
    clientHandler = undefined;
  }
  assert.equal(rejectedAtLimit, 1, '只有未启用保护的对照会话应超过模拟上游的100次限额');
  await writeFile(path.join(directory, 'result.json'), JSON.stringify({ passed: true, captures: captures.length, gateway: base, web: `http://127.0.0.1:${webPort}`, at: new Date().toISOString() }, null, 2));
  console.log(`Evidence ${directory}`);
  if (process.env.ROUND_GUARD_PREVIEW === '1') {
    await writeFile(path.join(root, '.sandbox/preview.json'), JSON.stringify({ directory, base, web: `http://127.0.0.1:${webPort}`, webKey: env.MAGPIE_WEB_KEY }));
    await new Promise(resolve => process.once('SIGINT', resolve));
  }
} catch (error) {
  console.error(log.replaceAll(env.MAGPIE_WEB_KEY, '<redacted>'));
  throw error;
} finally {
  await writeFile(path.join(directory, 'host.log'), log);
  gateway?.kill();
  upstream.closeAllConnections();
  upstream.close();
}
