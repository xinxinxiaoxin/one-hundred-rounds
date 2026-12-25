export const MARKER = '_magpie_round_guard';
export const INTERNAL_AGENT = 'roundguard-summary';
export const SUMMARY_PREFIX = 'Another language model started to solve this problem and produced a summary of its thinking process.';
export const CODEX_COMPACT = 'You are performing a CONTEXT CHECKPOINT COMPACTION.';
export const CLAUDE_COMPACT = 'Your task is to create a detailed summary of the conversation so far';

export function hookWaitMs(options = {}) {
  const configured = options.gatewayTimeoutMs;
  const budget = Number.isInteger(configured) ? Math.max(100, Math.min(30000, configured)) : 1000;
  return Math.floor(budget - Math.max(50, Math.min(5000, budget / 4)));
}

export function selectedProvider(id, providers) {
  if (providers.includes(id)) return id;
  if (isPirten(id)) return providers.find(isPirten);
}

export function directProviderOf(model, providers) {
  if (typeof model !== 'string' || !model.includes('/')) return;
  const direct = providers.find(id => model.startsWith(`${id}/`));
  return direct || selectedProvider(model.split('/', 1)[0], providers);
}

export function handles(body, ctx, options) {
  if (!options.enabled || !options.providers.length || (ctx.caller?.agent || ctx.agent) === INTERNAL_AGENT) return false;
  if (!['responses', 'anthropic', 'chat'].includes(ctx.protocol) || /\/(?:count_tokens|input_tokens)\/?$/.test(ctx.path || '')) return false;
  const model = body.model;
  if (typeof model !== 'string' || !model) return false;
  return Boolean(directProviderOf(model, options.providers) || !model.includes('/') || /^(?:group|auto)\//.test(model));
}

function providerIDs(value) {
  return Array.isArray(value) ? [...new Set(value.filter(id => typeof id === 'string' && id))] : [];
}

export function isPirten(id) {
  return typeof id === 'string' && id.toLowerCase() === 'pirten';
}

export function optionsOf(value = {}) {
  const localProviders = providerIDs(value.localProviders);
  const providers = [...new Set([...providerIDs(value.providers), ...localProviders])];
  for (const id of providers) if (isPirten(id) && !localProviders.includes(id)) localProviders.push(id);
  const backupModel = typeof value.backupModel === 'string' ? value.backupModel.trim() : '';
  const contextK = value.localContextK;
  const custom = value.timingVersion === 1 && Number.isSafeInteger(value.roundLimit) && value.roundLimit >= 2
    && Number.isSafeInteger(value.fallbackAt) && value.fallbackAt > value.roundLimit;
  const legacyLimit = Number.isInteger(value.roundLimit) && value.roundLimit >= 2 && value.roundLimit <= 95 ? value.roundLimit : 95;
  return {
    enabled: value.enabled !== false,
    providers,
    localProviders,
    nativeSummary: ['current', 'backup', 'code'].includes(value.nativeSummary) ? value.nativeSummary : (backupModel ? 'backup' : 'current'),
    localSummary: ['code', 'backup'].includes(value.localSummary) ? value.localSummary : 'current',
    localAt: Number.isSafeInteger(value.localAt) && value.localAt >= 3 ? value.localAt : 95,
    localContextK: Number.isSafeInteger(contextK) && contextK >= 0 && Number.isSafeInteger(contextK * 1000) ? contextK : 245,
    timingVersion: 1,
    roundLimit: custom ? value.roundLimit : legacyLimit,
    fallbackAt: custom ? value.fallbackAt : 100,
    backupModel: isPirten(backupModel.split('/')[0]) ? '' : backupModel,
  };
}

export function policyFor(options, provider) {
  const pluginFolding = options.localProviders.includes(provider);
  const summaryMethod = pluginFolding ? options.localSummary : options.nativeSummary;
  return {
    ...options, pluginFolding, summaryMethod,
    fallbackAt: pluginFolding ? options.localAt : options.fallbackAt,
    localContextK: pluginFolding ? options.localContextK : 0,
    backupModel: summaryMethod === 'backup' ? options.backupModel : '',
    useHandoff: pluginFolding || summaryMethod !== 'backup',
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

function codexTurn(metadata) {
  const turn = metadata['x-codex-turn-metadata'];
  if (typeof turn === 'string') {
    try { return JSON.parse(turn); } catch { return undefined; }
  }
  return turn;
}

export function compacting(body, ctx) {
  if (/(?:^|\/)compact\/?$/.test(ctx.path || '')) return true;
  const turn = codexTurn(body.client_metadata || {});
  if (turn?.request_kind === 'compaction') return true;
  const items = itemsOf(body, ctx.protocol);
  if (items.some(item => item.type === 'compaction_trigger')) return true;
  if (turn?.request_kind) return false;
  const system = textOf(body.system);
  if (ctx.protocol === 'anthropic' && /(?:^|\n)You are a helpful AI assistant tasked with summarizing conversations\./.test(system.slice(0, 2048))) return true;
  let lastUser;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].role === 'user') {
      lastUser = items[i];
      break;
    }
  }
  const text = textOf(lastUser?.content).trimStart();
  if (text.startsWith(SUMMARY_PREFIX) || text.startsWith('[会话摘要]')) return false;
  if (ctx.protocol === 'responses') return text.startsWith(CODEX_COMPACT);
  return ctx.protocol === 'anthropic' && claudeCompactAsk(text);
}

export function historyReplies(body, protocol, start = 0) {
  let count = 0;
  let inReply = false;
  const items = itemsOf(body, protocol);
  for (let i = start; i < items.length; i++) {
    const item = items[i];
    const kind = item.type || 'message';
    if (protocol === 'anthropic' && item.role === 'assistant' && item.content?.length === 1 && item.content[0]?.type === 'compaction') continue;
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

function childAnchor(items, prefixLength, beforeFirstTool) {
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
  if (beforeFirstTool && assignment >= 0) return JSON.stringify([stableClaudeItem(items[assignment]), '']);
  for (let i = assignment + 1; i < items.length; i++) {
    const item = items[i];
    if (item.role !== 'assistant' || !Array.isArray(item.content)) continue;
    const firstTool = item.content.find(part => part.type === 'tool_use');
    if (firstTool) return assignment < 0 ? firstTool.id : JSON.stringify([stableClaudeItem(items[assignment]), firstTool.id]);
  }
  return assignment < 0 ? '' : JSON.stringify([stableClaudeItem(items[assignment]), '']);
}

function windowIDs(body, ctx, legacy) {
  const metadata = body.client_metadata || {};
  const nested = ctx.protocol === 'responses' && !legacy && (!metadata.thread_id || !metadata['x-codex-window-id']);
  const turn = nested ? codexTurn(metadata) : undefined;
  const thread = metadata.thread_id || turn?.thread_id || ctx.session || body.prompt_cache_key || '';
  const window = metadata['x-codex-window-id'] || turn?.window_id || turn?.context_window_id;
  return { thread, window };
}

export function identifiedWindow(body, ctx) {
  const { thread, window } = windowIDs(body, ctx);
  if (thread || window) return true;
  if (ctx.protocol !== 'anthropic' || typeof body.metadata?.user_id !== 'string') return false;
  try { return Boolean(JSON.parse(body.metadata.user_id)?.session_id); }
  catch { return false; }
}

export function windowIdentity(body, ctx, legacy = false) {
  const { thread, window } = windowIDs(body, ctx, legacy);
  // Window IDs survive incremental Responses calls whose input contains only
  // the new turn. Older releases also included the first prompt in this key.
  if (ctx.protocol === 'responses' && window && !legacy) {
    return JSON.stringify([ctx.caller?.agent || ctx.agent, ctx.protocol, ctx.model || body.model, thread, window, ctx.kind || '']);
  }
  const prefix = [];
  const items = itemsOf(body, ctx.protocol);
  for (const item of items) {
    if (ctx.protocol === 'anthropic' && item.role === 'assistant' && Array.isArray(item.content) && item.content[0]?.type === 'compaction') {
      prefix.push({ role: 'assistant', content: [item.content[0]] });
      break;
    }
    if (item.role === 'assistant' || /_call$/.test(item.type || '') || item.type === 'reasoning') break;
    prefix.push(item);
  }
  const claude = ctx.protocol === 'anthropic';
  const firstTool = claude && ctx.kind === 'subagent' ? childAnchor(items, prefix.length, legacy) : '';
  const identity = [ctx.caller?.agent || ctx.agent, ctx.protocol, ctx.model || body.model, thread, body.metadata?.user_id || '', window || '', ctx.kind || '', firstTool, claude ? prefix.map(stableClaudeItem) : prefix];
  if (ctx.protocol === 'chat') identity.push(body.user || '');
  return JSON.stringify(identity);
}

export function isRoundLimit(error) {
  const text = typeof error === 'string' ? error : error?.message || '';
  if (/rate[ _-]?limit|\brpm\b|retry.after|限流|频率|速率|并发/i.test(text)) return false;
  // Time windows can be written as words, hyphenated units or shorthand.
  if (/\b(?:seconds?|secs?|minutes?|mins?|hours?|hrs?|days?)\b|(?:\bper\b|\/|\d)[\s-]*(?:s|secs?|m|mins?|h|hrs?|d)\b/i.test(text)) return false;
  if (/(?:每|\/)\s*[\d一二两三四五六七八九十百半]*\s*(?:秒|分|小时|天)|(?:秒|分钟|小时|天)\s*内/.test(text)) return false;
  return /(?:session|conversation).{0,100}(?:reached|exceeded|maximum|limit).{0,60}\b100\s+(?:requests|turns|rounds)\b/i.test(text)
    || /(?:会话|对话).{0,60}(?:上限|限制|已达到?|已回复|最多|超出|超过)\D{0,30}100\s*(?:次|轮)/.test(text)
    || /(?:会话|对话)(?:.{0,59}\D)?100\s*(?:次|轮).{0,40}(?:上限|限制|压缩)/.test(text);
}

export function markerFrom(body) {
  let value = body[MARKER];
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return undefined; }
  }
  return value && typeof value === 'object' ? value : undefined;
}
