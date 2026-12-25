import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { compacting, textOf } from '../lib/policy.js';

function toolsOf(body) {
  return (body.tools || []).flatMap(tool => tool.type === 'namespace' ? tool.tools.map(entry => ({ ...entry, namespace: tool.name })) : [tool]);
}

function call(tool, args) {
  assert.ok(tool, '客户端没有提供所需的工具');
  return { type: 'function_call', id: `fc_${randomUUID()}`, call_id: `call_${randomUUID()}`, name: tool.name, ...(tool.namespace ? { namespace: tool.namespace } : {}), arguments: JSON.stringify(args), status: 'completed' };
}

function reply(res, body, output) {
  const response = { id: `resp_${randomUUID()}`, object: 'response', status: 'completed', model: body.model, output, usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 } };
  const events = [{ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } }];
  output.forEach((item, output_index) => {
    events.push({ type: 'response.output_item.added', output_index, item });
    if (item.type === 'function_call') events.push({ type: 'response.function_call_arguments.done', output_index, item_id: item.id, arguments: item.arguments });
    else events.push({ type: 'response.output_text.delta', output_index, content_index: 0, delta: item.content[0].text });
    events.push({ type: 'response.output_item.done', output_index, item });
  });
  events.push({ type: 'response.completed', response });
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(events.map((event, sequence_number) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(''));
}

const message = text => ({ id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', status: 'completed', phase: 'final_answer', content: [{ type: 'output_text', text, annotations: [] }] });

export async function runCodex({ directory, base, env, setHandler, localV2 = false, largeParent = false }) {
  const imageCount = largeParent ? 2 : 102;
  const clientHome = path.join(directory, 'codex-home');
  const temp = path.join(directory, 'codex-temp');
  const work = path.join(directory, 'client-work');
  await mkdir(clientHome);
  await mkdir(temp);
  await mkdir(work);
  const tile = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAAlSURBVChTfcixDQAADMIw/n+aziRSBy9O0v4UpCAFKUhBClKsA0NXf4GI4kbyAAAAAElFTkSuQmCC', 'base64');
  const imagePaths = Array.from({ length: imageCount }, (_, i) => path.join(work, `tile-${i + 1}.png`));
  await Promise.all(imagePaths.map(file => writeFile(file, tile)));
  await writeFile(path.join(clientHome, 'config.toml'), `model = "${localV2 ? 'localonly' : 'selected'}/model"
model_provider = "fixture"
approval_policy = "never"
sandbox_mode = "read-only"
model_context_window = 200000
model_auto_compact_token_limit = 190000
[features]
multi_agent_v2 = ${localV2}
[model_providers.fixture]
name = "Fixture"
base_url = "${base}/v1"
wire_api = "responses"
experimental_bearer_token = "magpie-codex"
supports_websockets = false
`);
  let spawned = false;
  let steps = 0;
  let compactions = 0;
  let firstHandoff;
  let childDone = false;
  let parentReceived = false;
  const expectedImages = new Set();
  const receivedImages = new Set();
  const childResult = `CHILD_RESULT_${randomUUID()}`;
  let agentId;
  let failure;
  let limitSent = false;
  let recoveredFromLimit = false;
  const traffic = [];
  setHandler(async (req, res, body) => {
    try {
      const key = body.prompt_cache_key;
      assert.ok(key, 'Codex 请求缺少模拟上游用于限次的 prompt_cache_key');
      const text = JSON.stringify(body.input);
      const tools = toolsOf(body);
      for (const item of body.input || []) {
        if (item.type === 'function_call_output' && expectedImages.has(item.call_id)) {
          assert.ok(Array.isArray(item.output) && item.output.some(part => part.type === 'input_image' && part.image_url), `图片工具没有读出像素。${JSON.stringify(item.output).slice(0,180)}`);
          receivedImages.add(item.call_id);
        }
      }
      if (!traffic.length) await writeFile(path.join(directory, 'codex-tools.json'), JSON.stringify(tools, null, 2));
      const isChild = Boolean(req.headers['x-openai-subagent']);
      if (largeParent && (isChild || spawned)) {
        assert.ok(text.includes('PARENT_LOG_START') && text.includes('PARENT_LOG_END'), 'Parent context missing');
        assert.ok(text.includes('omitted') && text.length < 200000, 'Large history reached the upstream');
        if (isChild) assert.ok(text.includes('ROUNDGUARD_CHILD'), 'Fork assignment missing');
      }
      if (isChild && text.includes('MODEL_HANDOFF_OK')) firstHandoff ??= steps + 1;
      traffic.push({ key, count: body.input?.length, subagent: req.headers['x-openai-subagent'], metadata: body.client_metadata, session: req.headers.session_id, compact: text.includes('CONTEXT CHECKPOINT COMPACTION.') });
      if (compacting(body, { protocol: 'responses', path: req.url })) {
        assert.ok(!localV2, 'The local-only fixture rejects native compaction');
        compactions++;
        if (limitSent && steps === 35) recoveredFromLimit = true;
        reply(res, body, [message('Continue ROUNDGUARD_CHILD. Completed previous image reads. Keep reading the fixture image until the final result arrives.')]);
      } else if (isChild && steps === 35 && !limitSent && process.env.ROUND_GUARD_EARLY_ERROR === '1') {
        limitSent = true;
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'session_limit', message: 'This session has reached the limit of 100 requests. Please compact your conversation.' } }));
      } else if (!isChild && !spawned) {
        const spawnTool = tools.find(tool => /(^|__)spawn_agent$/.test(tool.name));
        if (!spawnTool) await writeFile(path.join(directory, 'codex-tools.json'), JSON.stringify(tools, null, 2));
        spawned = true;
        const assignment = 'ROUNDGUARD_CHILD. Run read-only fixture steps until the fixture returns its final result, then return it.';
        const args = localV2 ? { task_name: 'fixture', message: assignment, fork_turns: 'all' } : { message: assignment, fork_context: false };
        const output = [call(spawnTool, args)];
        if (largeParent) {
          const log = Array.from({ length: 50600 }, (_, index) => String(100000 + index) + ' file processed').join('\n');
          output.unshift({ ...message('PARENT_LOG_START\n' + log + '\nPARENT_LOG_END'), phase: 'commentary' });
        }
        reply(res, body, output);
      } else if (isChild) {
        if (steps++ < imageCount) {
          const tool = tools.find(tool => /(^|__)view_image$/.test(tool.name));
          const imageCall = call(tool, { path: imagePaths[steps - 1] });
          expectedImages.add(imageCall.call_id);
          reply(res, body, [imageCall]);
        } else {
          childDone = true;
          reply(res, body, [message(childResult)]);
        }
      } else {
        const received = (body.input || []).filter(item => item.type === 'function_call_output' || item.role === 'user' || item.role === 'developer');
        parentReceived ||= childDone && JSON.stringify(received).includes(childResult);
        if (parentReceived) { reply(res, body, [message(`Parent received ${childResult}`)]); return true; }
        const wait = tools.find(tool => /(^|__)(wait|wait_agent)$/.test(tool.name));
        if (!wait) await writeFile(path.join(directory, 'codex-tools.json'), JSON.stringify(tools, null, 2));
        if (localV2) {
          assert.ok(traffic.length < 125, 'V2 child result not received');
          reply(res, body, [call(wait, { timeout_ms: 10000 })]);
          return true;
        }
        const outputs = (body.input || []).filter(item => item.type === 'function_call_output').map(item => textOf(item.output)).join('\n');
        assert.doesNotMatch(outputs, /"errored"\s*:/, 'Codex 子代理已报错终止。' + outputs.slice(-800));
        agentId ||= outputs.match(/"agent_id"\s*:\s*"([^"]+)"/)?.[1];
        if (!agentId) await writeFile(path.join(directory, 'codex-parent-request.json'), JSON.stringify(body, null, 2));
        assert.ok(agentId, '未取得已创建的子代理ID');
        reply(res, body, [call(wait, { targets: [agentId], timeout_ms: 10000 })]);
      }
      return true;
    } catch (error) { failure = error; res.writeHead(400); res.end(error.message); return true; }
  });
  const executable = process.env.ROUND_GUARD_CODEX_BIN || 'codex.exe';
  const childProcess = spawn(executable, ['exec', '--skip-git-repo-check', '--json', '-C', work, 'Spawn one subagent for ROUNDGUARD_CHILD, wait for it to finish, and report its result.'], {
    cwd: work, env: { ...env, CODEX_HOME: clientHome, TEMP: temp, TMP: temp, PATH: process.env.PATH }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let stderr = '';
  childProcess.stdout.on('data', chunk => { output += chunk; });
  childProcess.stderr.on('data', chunk => { stderr += chunk; });
  const timer = setTimeout(() => childProcess.kill(), 180000);
  const [code] = await once(childProcess, 'exit');
  clearTimeout(timer);
  await writeFile(path.join(directory, 'codex-client.jsonl'), output);
  await writeFile(path.join(directory, 'codex-client.stderr'), stderr);
  await writeFile(path.join(directory, 'codex-traffic.json'), JSON.stringify(traffic, null, 2));
  if (failure) throw failure;
  assert.equal(code, 0, stderr.slice(-2000) + output.slice(-3000));
  assert.ok(childDone && parentReceived && output.includes(childResult), '父会话未实际收到子代理的唯一结果。' + output.slice(-4000));
  assert.equal(receivedImages.size, imageCount, '客户端返回成功图片的不同调用数');
  const parentKeys = new Set(traffic.filter(row => !row.subagent).map(row => row.key));
  const childKeys = new Set(traffic.filter(row => row.subagent).map(row => row.key));
  assert.ok(parentKeys.size && childKeys.size && [...childKeys].every(key => !parentKeys.has(key)), 'Codex 父子代理共用了上游计数窗口');
  if (localV2) {
    assert.equal(compactions, 0);
    if (largeParent) {
      assert.equal(firstHandoff, 1, 'V2 child did not use the model handoff on its first request');
      assert.equal(childKeys.size, 1);
      assert.equal(parentKeys.size, 2);
      console.log('PASS Codex V2 子代理继承 253K 父历史，首请求折叠，连续执行两个工具并交回结果');
      return 2;
    }
    assert.ok(firstHandoff && firstHandoff <= 32, 'V2 child missed model handoff');
    assert.ok(childKeys.size >= 3, 'V2 child did not continue through multiple folds');
    assert.equal(parentKeys.size, 1);
    console.log('PASS Codex V2 子代理完成 102 次工具续接并交回结果，首次本地交接轮次', firstHandoff, '独立子窗口数', childKeys.size);
    return childKeys.size - 1;
  }
  assert.ok(compactions > 0, '子代理没有进入原生压缩');
  if (process.env.ROUND_GUARD_EARLY_ERROR === '1') assert.ok(recoveredFromLimit, '提前达限后没有压缩恢复');
  console.log(`PASS Codex执行器: 子代理${steps - 1}次工具续接、${compactions}次原生压缩、结果交回父会话`);
}
