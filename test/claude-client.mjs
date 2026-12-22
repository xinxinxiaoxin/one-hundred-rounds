import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { compacting } from '../lib/policy.js';

async function desktopExecutable() {
  const root = path.join(process.env.LOCALAPPDATA, 'Claude-3p/claude-code');
  const files = await readdir(root, { recursive: true });
  const candidates = files.filter(file => /^\d+\.\d+\.\d+[\\/][^\\/]+[\\/]claude\.exe$/i.test(file));
  candidates.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  assert.ok(candidates.length, '未找到 Claude Desktop 内置执行器，请设置 ROUND_GUARD_CLAUDE_BIN');
  return path.join(root, candidates[0]);
}

function reply(res, body, content) {
  const message = { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model: body.model, content, stop_reason: content.some(part => part.type === 'tool_use') ? 'tool_use' : 'end_turn', usage: { input_tokens: 100, output_tokens: 5 } };
  if (!body.stream) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(message)); }
  const events = [{ type: 'message_start', message: { ...message, content: [], stop_reason: null } }];
  content.forEach((part, index) => {
    events.push({ type: 'content_block_start', index, content_block: part.type === 'tool_use' ? { ...part, input: {} } : { type: 'text', text: '' } });
    events.push({ type: 'content_block_delta', index, delta: part.type === 'tool_use' ? { type: 'input_json_delta', partial_json: JSON.stringify(part.input) } : { type: 'text_delta', text: part.text } });
    events.push({ type: 'content_block_stop', index });
  });
  events.push({ type: 'message_delta', delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: 5 } }, { type: 'message_stop' });
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
}

export async function runClaude({ directory, base, env, setHandler }) {
  const clientHome = path.join(directory, 'claude-home');
  const work = path.join(directory, 'claude-work');
  await mkdir(clientHome);
  await mkdir(work);
  const readPath = path.join(work, 'fixture.txt');
  await writeFile(readPath, Array.from({ length: 120 }, (_, index) => `Round guard read-only fixture ${index + 1}.`).join('\n'));
  const agentsFile = path.join(work, 'agents.json');
  await writeFile(agentsFile, JSON.stringify({ 'guard-worker': { description: 'Read the verification fixture and return its result.', prompt: 'ROUNDGUARD_CLAUDE_WORKER. Read the fixture until instructed to finish.', tools: ['Read'], model: 'inherit' } }));
  let steps = 0;
  let compactions = 0;
  let childDone = false;
  let parentReceived = false;
  const childResult = `CLAUDE_CHILD_RESULT_${randomUUID()}`;
  let fallbackSeen = false;
  let spawned = false;
  let finishChild;
  const childFinished = new Promise(resolve => { finishChild = resolve; });
  let failure;
  let limitSent = false;
  let recoveredFromLimit = false;
  const traffic = [];
  setHandler(async (req, res, body) => {
    if (!req.url.includes('/messages')) return false;
    try {
      const compact = compacting(body, { protocol: 'anthropic', path: req.url });
      const isChild = Boolean(req.headers['x-claude-code-agent-id']);
      const key = JSON.parse(body.metadata.user_id).session_id;
      assert.ok(key, 'Claude 请求缺少模拟上游用于限次的 session_id');
      if (isChild && JSON.stringify(body.messages).includes('SUMMARY_OK')) fallbackSeen = true;
      traffic.push({ key, compact, child: isChild, count: body.messages?.length, metadata: body.metadata, agent: req.headers['x-claude-code-agent-id'], session: req.headers['x-claude-code-session-id'] });
      if (traffic.length === 1) await writeFile(path.join(directory, 'claude-tools.json'), JSON.stringify(body.tools, null, 2));
      if (compact) {
        compactions++;
        if (limitSent && steps === 35) recoveredFromLimit = true;
        reply(res, body, [{ type: 'text', text: 'Continue the assigned fixture task. Read fixture.txt until instructed to finish. Previous read steps completed successfully.' }]);
      } else if (isChild && steps === 35 && !limitSent && process.env.ROUND_GUARD_EARLY_ERROR === '1') {
        limitSent = true;
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'This session has reached the limit of 100 requests. Please compact your conversation.' } }));
      } else if (isChild && steps++ < 102) {
        reply(res, body, [{ type: 'tool_use', id: `toolu_${randomUUID()}`, name: 'Read', input: { file_path: readPath, offset: steps, limit: 1 } }]);
      } else if (isChild) {
        childDone = true;
        finishChild();
        reply(res, body, [{ type: 'text', text: childResult }]);
      } else if (!spawned) {
        const agentTool = body.tools?.find(tool => ['Agent', 'Task'].includes(tool.name));
        assert.ok(agentTool, `没有子代理工具 ${JSON.stringify(body.tools?.map(tool => tool.name))}`);
        spawned = true;
        reply(res, body, [{ type: 'tool_use', id: `toolu_${randomUUID()}`, name: agentTool.name, input: { subagent_type: 'guard-worker', description: 'Verify fixture reads', prompt: `Read ${readPath} until the fixture instructs you to finish.` } }]);
      } else {
        await childFinished;
        const received = body.messages.filter(item => item.role === 'user');
        parentReceived ||= JSON.stringify(received).includes(childResult);
        reply(res, body, [{ type: 'text', text: parentReceived ? `Parent received ${childResult}` : 'Waiting for the delegated fixture result.' }]);
      }
      return true;
    } catch (error) { failure = error; res.writeHead(500); res.end(error.message); return true; }
  });
  const executable = process.env.ROUND_GUARD_CLAUDE_BIN || await desktopExecutable();
  const child = spawn(executable, ['-p', '--verbose', '--output-format', 'stream-json', '--model', 'selected/model', '--agents', agentsFile, '--allowedTools', 'Agent', 'Read', '--setting-sources', '', '--strict-mcp-config', '--autocompact', '190000', 'Delegate the fixture verification to guard-worker, then report its result.'], {
    cwd: work, env: {
      ...env, PATH: process.env.PATH, CLAUDE_CONFIG_DIR: clientHome,
      ANTHROPIC_BASE_URL: base, ANTHROPIC_API_KEY: 'magpie-claude', ANTHROPIC_AUTH_TOKEN: 'magpie-claude',
      ANTHROPIC_MODEL: 'selected/model', ANTHROPIC_DEFAULT_SONNET_MODEL: 'selected/model', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'selected/model',
      CLAUDE_CODE_GATEWAY_HINT_HEADERS: '1', CLAUDE_CODE_MAX_CONTEXT_TOKENS: '200000', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let stderr = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const timer = setTimeout(() => child.kill(), 180000);
  const [code] = await once(child, 'exit');
  clearTimeout(timer);
  await writeFile(path.join(directory, 'claude-client.jsonl'), output);
  await writeFile(path.join(directory, 'claude-client.stderr'), stderr);
  await writeFile(path.join(directory, 'claude-traffic.json'), JSON.stringify(traffic, null, 2));
  if (failure) throw failure;
  assert.equal(code, 0, stderr.slice(-1800) + output.slice(-2000));
  const notifications = output.trim().split('\n').map(line => JSON.parse(line));
  assert.ok(childDone && notifications.some(item => item.subtype === 'task_notification' && item.status === 'completed' && item.summary?.includes(childResult)), '未收到客户端产生的子代理完成通知。' + output.slice(-3000));
  assert.ok(parentReceived, '父模型收到的上下文缺少子代理的唯一结果');
  const parentKeys = new Set(traffic.filter(row => !row.child).map(row => row.key));
  const childKeys = new Set(traffic.filter(row => row.child).map(row => row.key));
  assert.ok(parentKeys.size && childKeys.size && [...childKeys].every(key => !parentKeys.has(key)), 'Claude 父子代理共用了上游计数窗口');
  assert.ok(compactions > 0 || fallbackSeen, 'Claude 子代理未完成压缩');
  if (process.env.ROUND_GUARD_EARLY_ERROR === '1') assert.ok(recoveredFromLimit, '提前达限后没有压缩恢复');
  console.log(`PASS Claude桌面内置执行器: 子代理${steps - 1}次工具续接、原生压缩${compactions}次、插件摘要${fallbackSeen ? '已生效' : '未触发'}、结果交回父会话`);
}
