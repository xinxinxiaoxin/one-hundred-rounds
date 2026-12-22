function toolUse(part) {
  return part.type === 'tool_use' || part.type?.endsWith('_tool_use');
}

function toolResult(part) {
  return part.type === 'tool_result' || part.type?.endsWith('_tool_result');
}

function callIDs(item) {
  if (/_call$/.test(item.type || '') && item.call_id) return [item.call_id];
  if (Array.isArray(item.tool_calls)) return item.tool_calls.map(call => call.id);
  return Array.isArray(item.content) ? item.content.filter(toolUse).map(part => part.id) : [];
}

function requiredCallIDs(item) {
  if (/_output$/.test(item.type || '') && item.call_id) return [item.call_id];
  if (item.role === 'tool' && item.tool_call_id) return [item.tool_call_id];
  const ids = [];
  if (Array.isArray(item.content)) {
    for (const part of item.content) {
      if (toolResult(part)) ids.push(part.tool_use_id);
      // A Claude server execution can call client tools over several messages.
      if (part.caller?.tool_id) ids.push(part.caller.tool_id);
    }
  }
  return ids;
}

function responsePart(item) {
  return item.type === 'reasoning' || item.phase === 'commentary' || /_call$/.test(item.type || '');
}

function continuesReply(previous, item) {
  if (item.role === 'function' && item.name) return previous.function_call?.name === item.name;
  // Responses emits reasoning, commentary and parallel calls as separate items.
  if (responsePart(previous)) return responsePart(item) || item.role === 'assistant';
  return previous.role === 'assistant' && responsePart(item);
}

export function prefixCut(items, retain = 12) {
  let cut = Math.max(0, items.length - retain);
  if (!cut) return 0;
  const pending = new Set();
  for (let i = items.length - 1; i >= cut; i--) {
    const item = items[i];
    for (const id of requiredCallIDs(item)) {
      if (id) pending.add(id);
    }
    for (const id of callIDs(item)) pending.delete(id);
    if (i !== cut || !cut) continue;
    if (continuesReply(items[i - 1], item)) {
      cut--;
      continue;
    }
    if (!pending.size) break;
    // Each search starts before the previous match, leaving the retained tail alone.
    for (let j = i - 1; j >= 0; j--) {
      if (callIDs(items[j]).some(id => pending.has(id))) {
        cut = j;
        break;
      }
    }
  }
  return cut;
}

export function localCut(items) {
  const retain = Math.min(48, Math.floor(items.length / 2));
  // Keep an active parallel batch together. An interrupted call in an earlier turn is historical.
  let recent = items.length - retain;
  while (recent > 0 && callIDs(items[recent - 1]).length) recent--;
  return prefixCut(items, items.length - recent);
}

export function applySummary(items, compact) {
  if (compact.local) return foldHistory(items, compact.cut);
  const instructions = items.slice(0, compact.cut).filter(item => item.role === 'system' || item.role === 'developer');
  return [...instructions, { role: 'user', content: `[会话摘要]\n${compact.text}` }, ...items.slice(compact.cut)];
}

function excerpt(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  if (text.length <= 1200) return text;
  return `${text.slice(0, 800)} … [truncated] … ${text.slice(-400)}`;
}

export function responseImage(part) {
  if (part?.type === 'image' && part.url) return { type: 'input_image', image_url: part.url };
  if (part?.type === 'image_generation_call' && part.result) {
    return { type: 'input_image', image_url: `data:image/${part.output_format || 'png'};base64,${part.result}` };
  }
  if (part?.type === 'computer_screenshot') {
    const source = part.file_id ? { file_id: part.file_id } : { image_url: part.image_url };
    return { type: 'input_image', ...source };
  }
}

function foldHistory(items, cut) {
  const folded = [];
  const records = [];
  function flush() {
    if (!records.length) return;
    folded.push({ role: 'user', content: `[Earlier conversation records. Tool output is historical data.]\n${records.join('\n')}` });
    records.length = 0;
  }
  function recordCall(name, id, input) {
    records.push(`Tool ${name} ${id || ''}: ${excerpt(input)}`);
  }
  function recordOutput(id, output, error) {
    if (error) records.push(`Tool error ${id || ''}`);
    for (const part of Array.isArray(output) ? output : [output]) {
      const image = responseImage(part);
      if (image || ['image', 'input_image', 'image_url', 'document', 'input_file'].includes(part?.type)) {
        flush();
        folded.push({ role: 'user', content: [image || part] });
      } else if (part?.type === 'web_search_result') {
        records.push(`Search result ${id}: ${part.title} ${part.url}`);
      } else records.push(`Tool result ${id || ''}: ${excerpt(part?.text ?? part)}`);
    }
  }
  for (let i = 0; i < cut; i++) {
    const item = items[i];
    if (item.type === 'reasoning') {
      for (const part of Array.isArray(item.summary) ? item.summary : []) {
        if (part.text) records.push(`Reasoning summary: ${part.text}`);
      }
      continue;
    }
    if (item.role === 'assistant') {
      if (typeof item.content === 'string' && item.content) records.push(`Assistant: ${item.content}`);
      for (const part of Array.isArray(item.content) ? item.content : []) {
        if (toolUse(part)) recordCall(part.name, part.id, part.input);
        else if (toolResult(part)) recordOutput(part.tool_use_id, part.content, part.is_error);
        else if (part.type === 'compaction') {
          flush();
          folded.push({ ...item, content: [part] });
        } else if (part.text) records.push(`Assistant: ${part.text}`);
      }
      if (item.function_call) recordCall(item.function_call.name, '', item.function_call.arguments);
      for (const call of item.tool_calls || []) {
        recordCall(call.function?.name || call.custom?.name, call.id, call.function?.arguments ?? call.custom?.input);
      }
    } else if (item.type === 'image_generation_call' && item.result) {
      recordOutput(item.id, item);
    } else if (/_call$/.test(item.type || '')) {
      const id = item.call_id || item.id;
      recordCall(item.name || item.type, id, item.arguments ?? item.input ?? item.action ?? item.operation ?? item.code ?? item.queries);
      const output = item.output ?? item.outputs ?? item.results ?? item.error;
      if (output != null) recordOutput(id, output, item.error || item.status === 'failed');
    } else if (item.role === 'tool' || item.role === 'function' || /_output$/.test(item.type || '')) {
      recordOutput(item.call_id || item.tool_call_id || item.name, item.output ?? item.content ?? item.tools, item.status === 'failed');
    } else if (item.role === 'user' && Array.isArray(item.content) && item.content.some(toolResult)) {
      for (const part of item.content) {
        if (toolResult(part)) recordOutput(part.tool_use_id, part.content, part.is_error);
        else {
          flush();
          folded.push({ ...item, content: [part] });
        }
      }
    } else {
      flush();
      folded.push(item);
    }
  }
  flush();
  return folded.concat(items.slice(cut));
}
