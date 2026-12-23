import assert from 'node:assert/strict';

function toolPair(protocol, turn) {
  const id = `call_${turn}`;
  const text = `read ${turn}`;
  if (protocol === 'responses') return [
    { type: 'function_call', call_id: id, name: 'read_file', arguments: '{}' },
    { type: 'function_call_output', call_id: id, output: text },
  ];
  if (protocol === 'anthropic') return [
    { role: 'assistant', content: [{ type: 'tool_use', id, name: 'read_file', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] },
  ];
  return [
    { role: 'assistant', tool_calls: [{ id, type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: id, content: text },
  ];
}

function checkUsage(usage, protocol, signal) {
  if (protocol === 'responses') {
    assert.equal(usage.total_tokens, signal ? 200001 : 105);
  } else if (protocol === 'anthropic') {
    assert.equal(usage.input_tokens, signal ? 200001 : 100);
  } else {
    assert.equal(usage.prompt_tokens, signal ? 200001 : 100);
    assert.equal(usage.total_tokens, usage.prompt_tokens + 5);
    assert.equal(usage._magpie_round_guard, undefined);
  }
}

async function mixedRoute({ ask, captures }, protocol, upstream, stream) {
  const group = upstream === 'chat' ? 'group/mixedchat' : 'group/mixed';
  const endpoint = { responses: '/v1/responses', anthropic: '/v1/messages', chat: '/v1/chat/completions' }[upstream];
  const session = `mixed-${protocol}-${upstream}-${stream}`;
  let protectedSession;
  for (const round of [95, 97, 100]) {
    const history = [{ role: 'user', content: 'Read the project files.' }];
    for (let turn = 1; turn < round; turn++) history.push(...toolPair(protocol, turn));
    const paths = new Set();
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = captures.length;
      const result = await ask(protocol, group, history, session, stream);
      assert.equal(result.status, 200, JSON.stringify(result));
      assert.equal(captures.length - before, 1, 'Mixed group made an extra upstream request');
      const { path, body } = captures.at(-1);
      paths.add(path);
      const selected = path === endpoint;
      const folded = selected && round === 100;
      const items = body.input || body.messages;
      assert.equal(body.model, 'model');
      assert.equal(JSON.stringify(items).includes('Earlier conversation records'), folded);
      const calls = items.filter(item => item.role === 'assistant' || item.type === 'function_call');
      if (folded) assert.ok(calls.length < 95);
      else assert.equal(calls.length, round - 1);
      assert.partialDeepStrictEqual(items.slice(-2), toolPair(upstream, round - 1));
      const key = protocol === 'anthropic' ? JSON.parse(body.metadata.user_id).session_id : body.prompt_cache_key;
      if (selected) {
        assert.ok(key && key !== session);
        if (folded) assert.notEqual(key, protectedSession);
        protectedSession = key;
      } else {
        assert.equal(key, session);
        assert.equal(result.body.usage?._magpie_round_guard, undefined);
      }
      if (upstream === 'chat' && stream && !selected) {
        assert.equal(body.stream_options?.include_usage, undefined);
        assert.equal(result.body.usage, undefined);
      } else checkUsage(result.body.usage, protocol, selected && round < 100);
    }
    assert.deepEqual(paths, new Set([endpoint, '/untouched' + endpoint]), session);
  }
}

// Streaming can drop the provider report. Without new assistant messages,
// only the recorded attempts can trigger protection.
async function fixedHistory({ ask, captures }, protocol) {
  const messages = [{ role: 'user', content: 'Keep checking the same task.' }];
  const session = `fixed-${protocol}-group`;
  let previous;
  for (let count = 1; count <= 101; count++) {
    const result = await ask(protocol, 'group/protected', messages, session, true);
    assert.equal(result.status, 200, `Streamed ${protocol} group request ${count}`);
    const { body } = captures.at(-1);
    const key = protocol === 'anthropic' ? JSON.parse(body.metadata.user_id).session_id : body.prompt_cache_key;
    assert.ok(key && key !== session);
    if (previous) assert.equal(key !== previous, count === 100, `${protocol} session change at request ${count}`);
    checkUsage(result.body.usage, protocol, count >= 95 && count < 100);
    previous = key;
  }
}

export async function runMixed(host) {
  for (const [protocol, upstream] of [['responses', 'responses'], ['anthropic', 'anthropic'], ['chat', 'responses'], ['chat', 'chat']]) {
    for (const stream of [false, true]) await mixedRoute(host, protocol, upstream, stream);
    console.log(`PASS mixed ${protocol} → ${upstream}: JSON/SSE, selected usage and local folding, untouched member and tool pairs`);
  }
  for (const protocol of ['responses', 'anthropic', 'chat']) {
    await fixedHistory(host, protocol);
    console.log(`PASS streamed ${protocol} group: 101 requests with fixed history and a new upstream session at 100`);
  }
}
