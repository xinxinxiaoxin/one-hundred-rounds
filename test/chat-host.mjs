import assert from 'node:assert/strict';

function assertToolPairs(items) {
  const calls = new Set();
  for (const item of items) {
    if (item.type === 'function_call') calls.add(item.call_id);
    for (const call of item.tool_calls || []) calls.add(call.id);
    if (item.type === 'function_call_output') assert.ok(calls.has(item.call_id), 'Responses tool output lost its call');
    if (item.role === 'tool') assert.ok(calls.has(item.tool_call_id), 'Chat tool output lost its call');
  }
}

export async function runChat({ ask, captures }) {
  for (const provider of ['selected', 'chatselected']) {
    const session = `antigravity-${provider}`;
    const messages = [{ role: 'system', content: 'Keep the test project instructions.' }, { role: 'user', content: 'Read files and finish the task.' }];
    let lastSession;
    const windows = new Set();
    for (let count = 1; count <= 200; count++) {
      const before = captures.length;
      const stream = count % 2 === 1;
      const result = await ask('chat', `${provider}/model`, messages, undefined, stream);
      assert.equal(result.status, 200, JSON.stringify(result));
      const upstream = captures.at(-1);
      assert.equal(upstream.path, provider === 'selected' ? '/v1/responses' : '/v1/chat/completions');
      const items = upstream.body.input || upstream.body.messages;
      assertToolPairs(items);
      const upstreamSession = upstream.body.prompt_cache_key;
      assert.ok(upstreamSession, 'Chat session ID was lost during routing');
      assert.notEqual(upstreamSession, session);
      if (lastSession && upstreamSession !== lastSession) {
        assert.ok(captures.slice(before).some(row => row.body.instructions?.includes('Summarize this coding conversation')), 'Chat session changed without a summary');
      }
      lastSession = upstreamSession;
      windows.add(upstreamSession);
      assert.equal(result.body.usage.completion_tokens, 5);
      if (count >= 95 && count < 100) {
        assert.equal(captures.length - before, 1, 'Chat started a backup summary before request 100');
        assert.doesNotMatch(JSON.stringify(items), /Earlier conversation records|SUMMARY_OK/);
        assert.ok(result.body.usage.prompt_tokens > 200000, 'Missing Chat compaction signal');
        assert.equal(result.body.usage.total_tokens, result.body.usage.prompt_tokens + 5);
      }
      if (count >= 100) {
        assert.ok(JSON.stringify(upstream.body).includes('SUMMARY_OK'), 'Chat fallback did not replace old history');
        assert.ok(items.length < 400, 'Chat tool history exceeded one protected window');
        if (count === 100) assert.ok(items.length < 30, 'The first Chat fallback kept the full history');
      }
      messages.push({ role: 'assistant', content: null, tool_calls: [0, 1].map(n => ({ id: `${session}-${count}-${n}`, type: 'function', function: { name: 'read_file', arguments: '{}' } })) });
      for (let n = 0; n < 2; n++) messages.push({ role: 'tool', tool_call_id: `${session}-${count}-${n}`, content: `read ${count}-${n}` });
    }
    assert.ok(windows.size >= 3, 'Chat did not compact through two windows');
    console.log(`PASS Chat → ${provider === 'selected' ? 'Responses' : 'Chat'}: 95–99 usage signals, 100 fallback, 200 requests, paired tools`);
    const untouched = await ask('chat', 'untouched/model', messages, `${session}-untouched`, true);
    assert.equal(untouched.status, 200);
    const plain = captures.at(-1).body;
    assert.ok(JSON.stringify(plain).includes('read 200-1'));
    assert.ok(!JSON.stringify(plain).includes('SUMMARY_OK'));
    assert.equal(plain.prompt_cache_key, `${session}-untouched`);
    if (untouched.body.usage) assert.equal(untouched.body.usage.prompt_tokens, 100);
  }
  const groupHistory = [{ role: 'user', content: 'Finish the group task.' }];
  for (let i = 0; i < 99; i++) groupHistory.push({ role: 'assistant', content: `Step ${i}` }, { role: 'user', content: 'Continue.' });
  const beforeGroup = captures.length;
  const group = await ask('chat', 'group/protected', groupHistory, 'chat-group', true);
  assert.equal(group.status, 200);
  assert.equal(captures.length - beforeGroup, 1, 'Chat groups must fold locally even with a backup model');
  assert.ok(JSON.stringify(captures.at(-1).body.input).includes('Earlier conversation records'));
  assert.notEqual(captures.at(-1).body.prompt_cache_key, 'chat-group');
  const limit = await ask('chat', 'selected/model', [{ role: 'user', content: 'FIXTURE_LIMIT_ERROR' }], 'chat-limit');
  assert.equal(limit.status, 400);
  assert.equal(limit.body.error.code, 'context_length_exceeded');
  console.log('PASS Chat unselected providers, local group folding with a backup and context-limit errors');
}
