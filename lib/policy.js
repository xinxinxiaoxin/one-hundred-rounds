export const MARKER = '_magpie_round_guard';
export const INTERNAL_AGENT = 'roundguard-summary';
export const SUMMARY_PREFIX = 'Another language model started to solve this problem and produced a summary of its thinking process.';
export const CODEX_COMPACT = 'You are performing a CONTEXT CHECKPOINT COMPACTION.';
export const CLAUDE_COMPACT = 'Your task is to create a detailed summary of the conversation so far';

export function optionsOf(value = {}) {
  const roundLimit = Number.isInteger(value.roundLimit) && value.roundLimit >= 2 && value.roundLimit <= 95 ? value.roundLimit : 95;
  const fallbackAt = Number.isInteger(value.fallbackAt) && value.fallbackAt > roundLimit && value.fallbackAt < 100 ? value.fallbackAt : Math.max(97, roundLimit + 1);
  return {
    enabled: value.enabled !== false,
    providers: Array.isArray(value.providers) ? value.providers.filter(id => typeof id === 'string' && id) : [],
    roundLimit,
    fallbackAt,
    backupModel: typeof value.backupModel === 'string' ? value.backupModel.trim() : '',
  };
}

export function itemsOf(body, protocol) {
  if (protocol === 'responses') {
    return typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : body.input || [];
  }
  return body.messages || [];
}

export function textOf(content) {
  if (typeof content === 'string') return content;
  return (Array.isArray(content) ? content : []).map(part => part?.text || '').join('\n');
}

export function compacting(body, ctx) {
  if ((ctx.path || '').includes('/compact')) return true;
  const metadata = body.client_metadata || {};
  let turn = metadata['x-codex-turn-metadata'];
  if (typeof turn === 'string') {
    try { turn = JSON.parse(turn); } catch { turn = undefined; }
  }
  if (turn?.request_kind === 'compaction') return true;
  const items = itemsOf(body, ctx.protocol);
  if (items.some(item => item.type === 'compaction_trigger')) return true;
  const system = textOf(body.system);
  if (system.slice(0, 2048).includes('You are a helpful AI assistant tasked with summarizing conversations.')) return true;
  const lastUser = items.filter(item => item.role === 'user').at(-1);
  const text = textOf(lastUser?.content).trimStart();
  if (text.startsWith(SUMMARY_PREFIX) || text.startsWith('[会话摘要]')) return false;
  return text.slice(0, 2048).includes(CODEX_COMPACT) || text.slice(0, 2048).includes(CLAUDE_COMPACT);
}

export function historyReplies(body, protocol) {
  let count = 0;
  let reasoning = 0;
  for (const item of itemsOf(body, protocol)) {
    const kind = item.type || 'message';
    if (kind === 'reasoning') { reasoning++; continue; }
    if (item.role === 'assistant' || /_call$/.test(kind)) {
      count++;
      reasoning = 0;
    } else if (item.role || /_output$/.test(kind)) {
      count += reasoning;
      reasoning = 0;
    }
  }
  return count + reasoning;
}

export function windowIdentity(body, ctx) {
  const metadata = body.client_metadata || {};
  const thread = metadata.thread_id || ctx.session || body.prompt_cache_key || '';
  const window = metadata['x-codex-window-id'];
  const prefix = [];
  for (const item of itemsOf(body, ctx.protocol)) {
    if (item.role === 'assistant' || /_call$/.test(item.type || '') || item.type === 'reasoning') break;
    prefix.push(item);
  }
  // Claude children may share both the session and the assigned prompt.
  const firstTool = ctx.protocol === 'anthropic' && ctx.kind === 'subagent'
    ? itemsOf(body, ctx.protocol).flatMap(item => Array.isArray(item.content) ? item.content : []).find(part => part.type === 'tool_use')?.id || ''
    : '';
  return JSON.stringify([ctx.caller?.agent || ctx.agent, ctx.protocol, ctx.model || body.model, thread, body.metadata?.user_id || '', window || '', ctx.kind || '', firstTool, prefix]);
}

export function isRoundLimit(error) {
  const text = typeof error === 'string' ? error : JSON.stringify(error || '');
  return /(?:session|conversation|会话|对话)[\s\S]{0,140}(?:limit of 100 requests|100\s*(?:次|轮|requests))|100\s*(?:次|轮)[\s\S]{0,60}(?:上限|压缩)/i.test(text);
}

export function markerFrom(body) {
  let value = body[MARKER];
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return undefined; }
  }
  return value && typeof value === 'object' ? value : undefined;
}
