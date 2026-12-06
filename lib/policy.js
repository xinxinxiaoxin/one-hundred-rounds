export const MARKER = '_magpie_round_guard';
export const INTERNAL_AGENT = 'roundguard-summary';
export const SUMMARY_PREFIX = 'Another language model started to solve this problem and produced a summary of its thinking process.';
export const CODEX_COMPACT = 'You are performing a CONTEXT CHECKPOINT COMPACTION.';
export const CLAUDE_COMPACT = 'Your task is to create a detailed summary of the conversation so far';
const CLAUDE_CONTINUATION = 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.';

export function hookWaitMs(options = {}) {
  const configured = options.gatewayTimeoutMs;
  const budget = Number.isInteger(configured) ? Math.max(100, Math.min(30000, configured)) : 1000;
  return Math.max(10, budget - Math.max(80, Math.min(5000, budget / 4)));
}

export function directProviderOf(model, providers) {
  return typeof model === 'string' ? providers.find(id => model.startsWith(`${id}/`)) : undefined;
}

export function handles(body, ctx, options) {
  if (!options.enabled || !options.providers.length || (ctx.caller?.agent || ctx.agent) === INTERNAL_AGENT) return false;
  if (!['responses', 'anthropic'].includes(ctx.protocol) || /\/(?:count_tokens|input_tokens)\/?$/.test(ctx.path || '')) return false;
  const model = body.model;
  if (typeof model !== 'string' || !model) return false;
  return Boolean(directProviderOf(model, options.providers) || !model.includes('/') || /^(?:group|auto)\//.test(model));
}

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

function claudeCompactAsk(text) {
  return text.startsWith(CLAUDE_COMPACT) || (text.startsWith('CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.') && text.slice(0, 2048).includes(`\n${CLAUDE_COMPACT}`));
}

export function compacting(body, ctx) {
  if (/(?:^|\/)compact\/?$/.test(ctx.path || '')) return true;
  const metadata = body.client_metadata || {};
  let turn = metadata['x-codex-turn-metadata'];
  if (typeof turn === 'string') {
    try { turn = JSON.parse(turn); } catch { turn = undefined; }
  }
  if (turn?.request_kind === 'compaction') return true;
  const items = itemsOf(body, ctx.protocol);
  if (items.some(item => item.type === 'compaction_trigger')) return true;
  if (turn?.request_kind) return false;
  const system = textOf(body.system);
  if (ctx.protocol === 'anthropic' && /(?:^|\n)You are a helpful AI assistant tasked with summarizing conversations\./.test(system.slice(0, 2048))) return true;
  const lastUser = items.filter(item => item.role === 'user').at(-1);
  const text = textOf(lastUser?.content).trimStart();
  if (text.startsWith(SUMMARY_PREFIX) || text.startsWith('[会话摘要]')) return false;
  if (ctx.protocol === 'responses') return text.startsWith(CODEX_COMPACT);
  return claudeCompactAsk(text);
}

export function historyReplies(body, protocol) {
  let count = 0;
  let inReply = false;
  for (const item of itemsOf(body, protocol)) {
    const kind = item.type || 'message';
    if (kind === 'reasoning' || item.role === 'assistant' || /_call$/.test(kind)) {
      if (!inReply) count++;
      inReply = true;
    } else if (item.role || /_output$/.test(kind)) {
      inReply = false;
    }
  }
  return count;
}

function stableClaudeBlock(part) {
  const { cache_control, ...block } = part;
  if (block.type === 'tool_result' && Array.isArray(block.content)) block.content = block.content.map(stableClaudeBlock);
  return block;
}

export function stableClaudeItem(item) {
  const { cache_control, ...message } = item;
  if (Array.isArray(message.content)) message.content = message.content.map(stableClaudeBlock);
  return message;
}

function childAnchor(items, prefixLength) {
  let assignment = -1;
  // Claude Code attaches the directive to the results of the parent's parallel calls.
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.role !== 'user' || !Array.isArray(item.content)) continue;
    const directive = item.content.find(part => part.type === 'text' && part.text.startsWith('<fork-boilerplate>\nYou are a worker fork.') && part.text.includes('</fork-boilerplate>\n\nYour directive: '));
    if (!directive) continue;
    const launch = item.content.find(part => part.type === 'tool_result' && textOf(part.content).includes('that fork is you.'));
    if (launch?.tool_use_id) return JSON.stringify(['fork', launch.tool_use_id]);
    assignment = i;
    break;
  }
  // A fork can append its assignment directly after the parent's tool results.
  // Further steering messages belong to that same child.
  for (let i = prefixLength + 1; assignment < 0 && i < items.length; i++) {
    const previous = items[i - 1];
    const item = items[i];
    if (previous.role !== 'user' || !Array.isArray(previous.content) || !previous.content.some(part => part.type === 'tool_result')) continue;
    if (item.role !== 'user' || (Array.isArray(item.content) && item.content.some(part => part.type === 'tool_result'))) continue;
    const text = textOf(item.content).trim();
    if (!text || text.startsWith('<system-reminder>') || claudeCompactAsk(text)) continue;
    assignment = i;
    break;
  }
  for (let i = assignment + 1; i < items.length; i++) {
    const item = items[i];
    if (item.role !== 'assistant' || !Array.isArray(item.content)) continue;
    const firstTool = item.content.find(part => part.type === 'tool_use');
    if (firstTool) return assignment < 0 ? firstTool.id : JSON.stringify([stableClaudeItem(items[assignment]), firstTool.id]);
  }
  return assignment < 0 ? '' : JSON.stringify([stableClaudeItem(items[assignment]), '']);
}

export function windowIdentity(body, ctx) {
  const metadata = body.client_metadata || {};
  const thread = metadata.thread_id || ctx.session || body.prompt_cache_key || '';
  const window = metadata['x-codex-window-id'];
  const prefix = [];
  const items = itemsOf(body, ctx.protocol);
  for (const item of items) {
    if (item.role === 'assistant' || /_call$/.test(item.type || '') || item.type === 'reasoning') break;
    prefix.push(item);
  }
  const claude = ctx.protocol === 'anthropic';
  const firstTool = claude && ctx.kind === 'subagent' ? childAnchor(items, prefix.length) : '';
  return JSON.stringify([ctx.caller?.agent || ctx.agent, ctx.protocol, ctx.model || body.model, thread, body.metadata?.user_id || '', window || '', ctx.kind || '', firstTool, claude ? prefix.map(stableClaudeItem) : prefix]);
}

export function nativeWindowSession(body, ctx, digest) {
  let anchor;
  if (ctx.protocol === 'responses') {
    anchor = body.client_metadata?.['x-codex-window-id'];
    if (typeof anchor !== 'string' || !/^.+:[1-9]\d*$/.test(anchor)) return;
  } else if (ctx.protocol === 'anthropic') {
    for (const item of itemsOf(body, ctx.protocol)) {
      if (item.role === 'assistant') break;
      if (item.role !== 'user') continue;
      const parts = typeof item.content === 'string' ? [item.content] : (item.content || []).map(part => part.text);
      anchor = parts.find(text => typeof text === 'string' && text.startsWith(`${CLAUDE_CONTINUATION}\n`));
      if (anchor) break;
    }
    if (!anchor) return;
  } else return;
  const hex = digest([ctx.protocol, ctx.model || body.model, ctx.session || '', body.metadata?.user_id || '', anchor]);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function isRoundLimit(error) {
  const text = typeof error === 'string' ? error : error?.message || '';
  if (/per (?:second|minute|hour|day)|\/(?:s|min|hour|day)\b|rpm\b|retry.after|每(?:秒|分钟|小时|天)/i.test(text)) return false;
  return /(?:session|conversation).{0,100}(?:reached|exceeded|maximum|limit).{0,60}\b100 requests\b|(?:会话|对话).{0,60}100\s*(?:次|轮).{0,40}(?:上限|限制|压缩)|(?:会话|对话).{0,50}(?:上限|限制).{0,30}100\s*(?:次|轮)/i.test(text);
}

export function markerFrom(body) {
  let value = body[MARKER];
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return undefined; }
  }
  return value && typeof value === 'object' ? value : undefined;
}
