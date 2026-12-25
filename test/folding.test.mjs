import assert from 'node:assert/strict';
import test from 'node:test';
import { applySummary, localFold, matchesSummary, prefixCut, summarize } from '../lib/compact.mjs';
import { digest } from '../lib/state.mjs';

const history = count => Array.from({ length: count }, (_, index) => ({
  role: index % 2 ? 'assistant' : 'user', content: String(index),
}));

test('partial summary messages and incomplete details both trigger local folding', async t => {
  const input = history(193);
  const content = [{ type: 'output_text', text: 'Partial summary' }];
  const message = { type: 'message', content };
  const replies = [
    { incomplete_details: { reason: 'max_output_tokens' }, output: [message] },
    { status: 'completed', output: [{ ...message, status: 'incomplete' }] },
    { status: 'completed', output: [message, { ...message, status: 'in_progress' }] },
    { status: 'completed', output: [] },
  ];
  t.mock.method(globalThis, 'fetch', async () => Response.json(replies.shift()));
  while (replies.length) {
    const compact = await summarize({ body: { input }, protocol: 'responses', model: 'backup/model', signal: AbortSignal.timeout(1000) });
    assert.equal(compact.local, true);
    assert.equal(applySummary(input, compact)[0].content, '0');
  }
});

test('Responses keeps reasoning, commentary and a pending custom tool with the whole parallel batch', () => {
  const before = [{ role: 'developer', content: 'Report to the parent.' }, ...history(99)];
  const batch = [
    { type: 'reasoning', encrypted_content: 'reasoning-token' },
    { role: 'assistant', content: 'Checking the files.' },
    { type: 'custom_tool_call', name: 'patch', call_id: 'waiting', input: 'pending work' },
  ];
  for (let i = 0; i < 60; i++) batch.push({ type: 'function_call', name: 'read', call_id: String(i), arguments: '{}' });
  for (let i = 0; i < 60; i++) batch.push({ type: 'function_call_output', call_id: String(i), output: 'OK' });
  const input = [...before, ...batch];
  const fold = localFold(input, 'responses');
  assert.equal(prefixCut(input), before.length);
  assert.equal(fold.cut, before.length);
  assert.deepEqual(applySummary(input, fold).slice(-batch.length), batch);
  assert.doesNotMatch(JSON.stringify(fold), /pending work|Report to the parent/);
  const oldCut = before.length + 3;
  assert.equal(matchesSummary(input, { cut: oldCut, prefix: digest(input.slice(0, oldCut)), text: 'Old summary' }), false);
});

test('a result arriving after a saved fold restores the earlier tool call', () => {
  const call = { type: 'custom_tool_call', name: 'patch', call_id: 'late', input: 'edit' };
  const input = [...history(25), call, ...history(99)];
  const saved = localFold(input, 'responses');
  assert.ok(matchesSummary(input, saved));
  input.push({ type: 'custom_tool_call_output', call_id: 'late', output: 'OK' });
  assert.equal(matchesSummary(input, saved), false);
  const updated = localFold(input, 'responses');
  assert.ok(applySummary(input, updated).includes(call));
});

test('local handoff keeps a pending batch intact across interleaved results and a later fold', () => {
  const before = history(39);
  const commands = Array.from({ length: 128 }, (_, index) => 'check package-' + index).join('\n');
  const batch = [
    { type: 'reasoning', encrypted_content: 'opaque' },
    { role: 'assistant', phase: 'commentary', content: 'Checking the workspace.' },
    { type: 'custom_tool_call', call_id: 'batch', name: 'exec', input: commands },
  ];
  for (let index = 0; index < 120; index++) {
    if (index === 20) batch.push({ type: 'agent_message', author: '/root/worker', recipient: '/root', content: [{ type: 'input_text', text: 'Message Type: MESSAGE\nProgress' }] });
    if (index === 60) batch.push({ role: 'developer', content: [{ type: 'input_text', text: 'Message Type: FINAL_ANSWER\nTask name: /root/worker' }] });
    const id = 'read-' + index;
    batch.push({ type: 'function_call', name: 'read', call_id: id, arguments: '{}' },
      { type: 'function_call_output', call_id: id, output: 'done' });
  }
  const input = [...before, ...batch];
  const compact = { ...localFold(input, 'responses', 3), handoff: true };
  assert.equal(compact.cut, before.length);
  assert.deepEqual(applySummary(input, compact).slice(-batch.length), batch);
  const canceled = input.with(before.length + 2, { ...batch[2], status: 'cancelled' });
  assert.ok(localFold(canceled, 'responses', 3).cut > before.length + 2);
  input.push({ type: 'custom_tool_call_output', call_id: 'batch', output: '128 completed' });
  assert.ok(matchesSummary(input, compact));
  assert.deepEqual(applySummary(input, compact).slice(-batch.length - 1), input.slice(before.length));
  input.push(...history(99));
  const updated = { ...localFold(input, 'responses', 3), handoff: true };
  const records = applySummary(input, updated);
  assert.ok(records.some(item => item.content?.includes(commands)));
  assert.ok(records.some(item => item.content?.includes('Tool result batch: 128 completed')));
  assert.ok(records.includes(batch.find(item => item.type === 'agent_message')));
  assert.doesNotMatch(JSON.stringify(records), /opaque/);
});

test('local handoff preserves command batches, V2 assignments, plans and failures amid long logs', () => {
  const instructions = [
    { role: 'developer', content: 'Return the findings to the parent.' },
    { role: 'user', content: 'Verify all packages. Keep the original files.' },
  ];
  const commands = Array.from({ length: 128 }, (_, index) => 'run checks for package-' + index).join('\n');
  const assignment = JSON.stringify({ task_name: 'inspect', message: 'Review only lib/worker.js. ' + 'details '.repeat(500) });
  const report = 'Message Type: FINAL_ANSWER\nTask name: /root/inspect\n' + 'results '.repeat(500) + '\nNext step: review log.';
  const input = [
    ...instructions,
    { type: 'function_call', namespace: 'functions', name: 'collaboration__spawn_agent', call_id: 'child', arguments: assignment },
    { type: 'function_call_output', call_id: 'child', output: report },
    { type: 'function_call', name: 'update_plan', call_id: 'plan', arguments: '{"pending":"Check outstanding failures"}' },
    { type: 'function_call_output', call_id: 'plan', output: 'Plan updated.' },
    { type: 'custom_tool_call', name: 'exec', call_id: 'batch', input: commands },
    { type: 'custom_tool_call_output', call_id: 'batch', output: 'Process running with session ID 3833' },
  ];
  const noise = '0 errors. '.repeat(300);
  const evidence = ['"exit_code":17', 'ERROR src/broken.js:68', 'modified lib/worker.js', '113 tests passed'];
  for (let index = 0; index < 120; index++) {
    const id = 'job-' + index;
    input.push({ type: 'function_call', name: 'exec_command', call_id: id, arguments: '{}' },
      { type: 'function_call_output', call_id: id, output: noise + (evidence[index] || 'done') + noise });
  }
  input.push(...history(99));
  const compact = { ...localFold(input, 'responses'), handoff: true, triggeredAt: Date.UTC(2026, 11, 14) };
  const folded = applySummary(input, compact);
  assert.deepEqual(folded.slice(0, 2), instructions);
  const records = folded[2].content;
  assert.ok(records.length < 145000);
  assert.match(records, /Local handoff at 2026-12-14T00:00:00.000Z/);
  assert.match(records, /functions\.collaboration__spawn_agent/);
  for (const expected of [assignment, report, 'Check outstanding failures', commands, 'session ID 3833', ...evidence]) {
    assert.ok(records.includes(expected), expected.slice(0, 80));
  }
  assert.match(records, /omitted/);
});

test('local handoff records terminal call statuses even when a tool sent no output', () => {
  const calls = ['cancelled', 'canceled', 'incomplete', 'failed'].map(status => ({
    type: 'function_call', name: 'exec_command', call_id: 'check-' + status, arguments: 'npm test', status,
  }));
  const input = [...calls, ...history(99)];
  const records = applySummary(input, { ...localFold(input, 'responses'), handoff: true })[0].content;
  for (const call of calls) assert.ok(records.includes('Tool status ' + call.call_id + ': ' + call.status));
  assert.doesNotMatch(records, /Tool result/);
});

test('local handoff masks credentials in generated records without changing the source', () => {
  const input = [
    { role: 'user', content: 'Run the checks.' },
    { role: 'assistant', content: 'API_KEY=placeholder-key' },
    { type: 'function_call', name: 'verify', call_id: 'verify', arguments: '{"password":"test placeholder-pass"}' },
    { type: 'function_call_output', call_id: 'verify', output: 'Authorization: Bearer placeholder-token\nExit code: 1' },
    { type: 'function_call', name: 'verify', call_id: 'quoted', arguments: JSON.stringify({ password: 'start"placeholder-tail', request: 'keep-request' }) },
    { type: 'function_call', name: 'exec_command', call_id: 'cli', arguments: JSON.stringify({ cmd: 'example --token placeholder-token --password "two words placeholder-pass" --format text' }) },
    ...history(99),
  ];
  const records = applySummary(input, { ...localFold(input, 'responses'), handoff: true })[1].content;
  assert.doesNotMatch(records, /placeholder/);
  assert.match(records, /redacted.*Exit code: 1/s);
  assert.match(records, /keep-request.*--format text/s);
  assert.equal(input[2].arguments, '{"password":"test placeholder-pass"}');
});

test('older Responses records retain visible summaries, patch operations and hosted tool results', () => {
  const input = [
    { role: 'user', content: 'Check the file.' },
    { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Found the cause.' }], encrypted_content: 'opaque' },
    { type: 'apply_patch_call', call_id: 'edit', operation: { type: 'delete_file', path: 'old.txt' } },
    { type: 'apply_patch_call_output', call_id: 'edit', status: 'failed', output: 'read only' },
    { type: 'mcp_call', id: 'hosted', name: 'check_file', arguments: '{}', output: 'file still there' },
    { type: 'code_interpreter_call', id: 'plot', code: 'plot()', outputs: [{ type: 'image', url: 'data:image/png;base64,QUJD' }] },
    ...history(99),
  ];
  const folded = applySummary(input, localFold(input, 'responses'));
  assert.match(folded[1].content, /Found the cause.*old.txt.*error.*read only.*check_file.*file still there.*plot()/s);
  assert.doesNotMatch(folded[1].content, /opaque|base64/);
  assert.deepEqual(folded[2].content, [{ type: 'input_image', image_url: 'data:image/png;base64,QUJD' }]);
});

test('old tool inputs and results stay verbatim when the combined payload fits', () => {
  const argumentsText = JSON.stringify({ patch: 'a'.repeat(4000) + 'preserve-this-line' + 'b'.repeat(3000) });
  const output = 'first\n'.repeat(5000) + 'arbitrary middle value 318\n' + 'last\n'.repeat(5000);
  const messages = [
    { role: 'user', content: 'Fix the imported file.' },
    { role: 'assistant', tool_calls: [{ id: 'patch', function: { name: 'apply', arguments: argumentsText } }] },
    { role: 'tool', tool_call_id: 'patch', content: output }, ...history(99),
  ];
  const records = applySummary(messages, localFold(messages, 'chat'))[1].content;
  assert.ok(records.includes(argumentsText));
  assert.ok(records.includes(output));
  assert.doesNotMatch(records, /omitted/);
});

test('oversized logs share space and preserve ordered evidence between the head and tail', () => {
  const user = { role: 'user', content: 'Keep the current assignment. ' + 'u'.repeat(160000) };
  const input = [user];
  const noise = '📎'.repeat(1500);
  for (let i = 0; i < 32; i++) {
    const call_id = String(i);
    const output = ['begin', 'ERROR test exit code 1', '子代理结论 待办重新运行', 'modified src/guard.js', '6 tests passed', 'end'].join(noise);
    input.push({ type: 'function_call', call_id, name: 'run', arguments: '{}' },
      { type: 'function_call_output', call_id, output });
  }
  input.push(...history(99));
  const folded = applySummary(input, localFold(input, 'responses'));
  assert.deepEqual(folded[0], user);
  const records = folded[1].content;
  assert.ok(records.length < 135000);
  assert.ok(records.isWellFormed());
  const results = records.split(/Tool result \d+: /).slice(1);
  assert.equal(results.length, 32);
  for (const result of results) {
    assert.match(result.replaceAll('📎', ''), /begin.*omitted.*ERROR test exit code 1.*子代理结论 待办重新运行.*modified src\/guard.js.*6 tests passed.*end/s);
    assert.equal(result.split('ERROR test exit code 1').length, 2);
  }
});

test('large parallel batches retain a mid-log diagnostic amid generic error mentions', () => {
  const input = [{ role: 'user', content: 'Check all packages.' }];
  const diagnostic = 'ERROR src/a.js:17 missing export';
  const noise = '0 errors. '.repeat(50);
  for (let round = 0; round < 99; round++) {
    const ids = Array.from({ length: 5 }, (_, i) => String(round * 5 + i));
    for (const call_id of ids) input.push({ type: 'function_call', call_id, name: 'test', arguments: '{}' });
    for (const call_id of ids) {
      const output = noise + (call_id === '100' ? diagnostic : 'all good') + noise;
      input.push({ type: 'function_call_output', call_id, output });
    }
  }
  const records = applySummary(input, localFold(input, 'responses'))[1].content;
  assert.equal(records.split(diagnostic).length, 2);
  const payloads = records.split(/Tool result \d+: /).slice(1).map(block => block.split('\nTool ')[0]);
  assert.equal(payloads.length, 470);
  assert.ok(payloads.every(text => text.length < 330));
});

test('Claude keeps an active server execution and its client calls through the final result', () => {
  const messages = history(99);
  const start = messages.length;
  for (let i = 0; i < 26; i++) {
    const content = [];
    if (!i) content.push({ type: 'server_tool_use', name: 'code_execution', id: 'run', input: { code: 'read()' } });
    content.push({ type: 'tool_use', name: 'read', id: String(i), input: {}, caller: { type: 'code_execution_20260120', tool_id: 'run' } });
    messages.push({ role: 'assistant', content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: String(i), content: 'OK' }] });
  }
  assert.equal(localFold(messages, 'anthropic').cut, start);
  messages.push({ role: 'assistant', content: [{ type: 'code_execution_tool_result', tool_use_id: 'run', content: { stdout: 'done' } }] }, ...history(11));
  assert.equal(prefixCut(messages), start);
});

test('Chat pairs repeated legacy function names in order and folds custom tools with their inputs', () => {
  const pair = path => [
    { role: 'assistant', function_call: { name: 'read', arguments: JSON.stringify({ path }) } },
    { role: 'function', name: 'read', content: 'read OK' },
  ];
  const messages = [...history(1), ...pair('first.md'), ...pair('second.md')];
  assert.equal(prefixCut([...messages, ...history(9)]), 1);
  messages.push({ role: 'assistant', tool_calls: [{ id: 'edit', type: 'custom', custom: { name: 'patch', input: 'update file' } }] },
    { role: 'tool', tool_call_id: 'edit', content: 'patch OK' }, ...history(99));
  const folded = applySummary(messages, localFold(messages, 'chat'));
  assert.ok(!folded.some(item => item.role === 'function'));
  assert.match(folded[1].content, /read.*first.md.*read OK.*read.*second.md.*read OK.*patch.*update file.*patch OK/s);
});

test('Claude preserves a signed compaction and records the MCP call, error and attached image', () => {
  const compact = { role: 'assistant', content: [{ type: 'compaction', content: 'Task in progress', signature: 'signed' }] };
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } };
  const messages = [compact, { role: 'user', content: 'Read the ticket.' }, { role: 'assistant', content: [
    { type: 'mcp_tool_use', id: 'mcp', name: 'find_ticket', server_name: 'issues', input: { ticket: 'T-300' } },
    { type: 'mcp_tool_result', tool_use_id: 'mcp', is_error: true, content: [{ type: 'text', text: 'denied' }, image] },
  ] }, ...history(99)];
  const folded = applySummary(messages, localFold(messages, 'anthropic'));
  assert.deepEqual(folded.slice(0, 2), messages.slice(0, 2));
  assert.match(folded[2].content, /find_ticket.*T-300.*error.*denied/is);
  assert.deepEqual(folded[3].content, [image]);
});

test('a signed Claude compaction beside tools stays local without stranding the result', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected backup call'));
  const block = { type: 'compaction', content: 'Keep the assignment', signature: 'signed' };
  const messages = [
    { role: 'assistant', content: [block, { type: 'text', text: 'Reading' }, { type: 'tool_use', id: 'a', name: 'read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'file contents' }, { type: 'text', text: 'Report back.' }] },
    ...history(99),
  ];
  const compact = await summarize({ body: { messages }, protocol: 'anthropic', model: 'backup/model', signal: AbortSignal.timeout(1000) });
  assert.equal(compact.local, true);
  assert.equal(matchesSummary(messages, { cut: 2, prefix: digest(messages.slice(0, 2)), text: 'Old summary' }), false);
  const folded = applySummary(messages, compact);
  assert.deepEqual(folded[0], { role: 'assistant', content: [block] });
  assert.match(folded[1].content, /Reading.*read a.*file contents/s);
  assert.deepEqual(folded[2].content, [{ type: 'text', text: 'Report back.' }]);
});

test('Responses sends generated images and computer screenshots to the backup model as images', async t => {
  process.env.MAGPIE_ADDR = '127.0.0.1:3425';
  let parts;
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    parts = JSON.parse(init.body).input[0].content;
    return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'Continue.' }] }] });
  });
  const input = [
    { type: 'image_generation_call', result: 'QUJD', output_format: 'webp' },
    { type: 'computer_call', call_id: 'screen', action: { type: 'screenshot' } },
    { type: 'computer_call_output', call_id: 'screen', output: { type: 'computer_screenshot', image_url: 'data:image/png;base64,REVG' } },
    ...history(25),
  ];
  await summarize({ body: { input }, protocol: 'responses', model: 'backup/model', signal: AbortSignal.timeout(1000) });
  assert.doesNotMatch(parts[0].text, /QUJD|base64/);
  assert.deepEqual(parts.slice(1), [
    { type: 'input_image', image_url: 'data:image/webp;base64,QUJD' },
    { type: 'input_image', image_url: 'data:image/png;base64,REVG' },
  ]);
});
