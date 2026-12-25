import { MARKER, markerFrom, compacting, isRoundLimit, CODEX_COMPACT, CLAUDE_COMPACT, optionsOf, policyFor, handles, directProviderOf, selectedProvider, historyReplies, itemsOf, isPirten } from './lib/policy.js';
import { applyPirten, pirtenThreshold } from './lib/pirten.js';
import { applySummary, localCut } from './lib/history.js';
import { contextTokens, planContextFold } from './lib/context.js';

function visitLastUserText(body, protocol, visit) {
  if (protocol === 'responses' && typeof body.input === 'string') return visit(body, 'input', 0);
  const items = protocol === 'responses' ? body.input : body.messages;
  if (!Array.isArray(items)) return;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.role !== 'user') continue;
    if (typeof item.content === 'string') visit(item, 'content', 0);
    else if (Array.isArray(item.content)) item.content.forEach((part, index) => {
      if (typeof part.text === 'string') visit(part, 'text', index);
    });
    return;
  }
}

function applyPatch(body, protocol, patch) {
  if (!patch) return false;
  if (patch.compact) {
    body[protocol === 'responses' ? 'input' : 'messages'] = applySummary(itemsOf(body, protocol), patch.compact);
    if (patch.compact.cut) delete body.previous_response_id;
  }
  if (patch.session) {
    if (protocol === 'responses' || protocol === 'chat') body.prompt_cache_key = patch.session;
    else if (!body.metadata?.user_id) {
      body.metadata = { ...body.metadata, user_id: JSON.stringify({ session_id: patch.session }) };
    } else if (typeof body.metadata.user_id === 'string') {
      try {
        const user = JSON.parse(body.metadata.user_id);
        if (user && typeof user.session_id === 'string') body.metadata.user_id = JSON.stringify({ ...user, session_id: patch.session });
      } catch { /* Older clients use an opaque user identifier. */ }
    }
  }
  return Boolean(patch.compact || patch.session);
}

// Magpie runs this hook even while Bun starts or its counter file is unavailable.
// In that case only the history in the current request is known.
function historyGuard(body, ctx) {
  const options = optionsOf(ctx.options);
  if (!handles(body, ctx, options) || compacting(body, ctx)) return;
  const requests = historyReplies(body, ctx.protocol) + 1;
  const items = itemsOf(body, ctx.protocol);
  const ordinary = options.localProviders.find(id => !isPirten(id));
  const contextPlan = ordinary ? planContextFold(body, items, policyFor(options, ordinary)) : undefined;
  if (!options.providers.some(isPirten) && !contextPlan && requests < options.roundLimit && (!ordinary || requests < options.localAt)) return;
  const patches = {};
  const folds = new Map();
  for (const id of options.providers) {
    if (isPirten(id)) {
      // The stateless fallback cannot remember a new conversation across calls.
      const threshold = pirtenThreshold(options);
      const manual = requests >= options.localAt || Boolean(threshold && contextTokens(body, items) >= threshold);
      patches[id] = { requests, manual };
      continue;
    }
    const policy = policyFor(options, id);
    const plan = policy.pluginFolding && contextPlan;
    if (!plan && requests < policy.fallbackAt) continue;
    const key = plan || policy.fallbackAt;
    if (!folds.has(key)) {
      const cut = plan ? plan.cut : localCut(items, policy.fallbackAt);
      folds.set(key, { cut, remaining: historyReplies(body, ctx.protocol, cut) + 1 });
    }
    const { cut, remaining } = folds.get(key);
    const session = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, letter => {
      const digit = Math.floor(Math.random() * 16);
      return (letter === 'x' ? digit : (digit & 3) | 8).toString(16);
    });
    const compact = plan || (cut && remaining < requests ? { local: true, cut, handoff: true } : undefined);
    patches[id] = { session, requests: remaining, compact };
  }
  return { providers: options.providers, localProviders: options.localProviders, roundLimit: options.roundLimit, requests, patches };
}

export function onRequest(body, ctx) {
  const options = optionsOf(ctx.options);
  if (handles(body, ctx, options) && isPirten(directProviderOf(body.model, options.providers)) && compacting(body, ctx)) {
    return ctx.reject(400, 'Pirten 不支持原生压缩，请在当前会话整理进度后开新会话继续。');
  }
  const mark = markerFrom(body) || historyGuard(body, ctx);
  if (!mark) return;
  delete body[MARKER];
  if (mark.pirtenLimit && isPirten(mark.directProvider)) {
    return ctx.reject(400, 'Pirten 已明确返回本会话达到 100 次调用上限。请开新会话继续，重复压缩无法增加调用次数。');
  }
  ctx.state.guard = mark;
  if (mark.native) {
    if (mark.backupModel) body.model = mark.backupModel;
    return body;
  }
  const quotes = {};
  visitLastUserText(body, ctx.protocol, (part, key, index) => {
    const original = part[key];
    const routed = original.split(CODEX_COMPACT).join('You are performing a CONTEXT CHECKPOINT SUMMARY.')
      .split(CLAUDE_COMPACT).join('Your task is to prepare a summary of the conversation so far');
    if (routed !== original) {
      quotes[index] = { original, routed };
      part[key] = routed;
    }
  });
  if (Object.keys(quotes).length) ctx.state.quotes = quotes;
  return body;
}

export function onProvider(body, ctx) {
  const mark = ctx.state.guard;
  if (!mark) return;
  const selected = selectedProvider(ctx.provider.id, mark.providers);
  ctx.state.active = !mark.native && Boolean(selected);
  ctx.state.pluginFolding = mark.localProviders?.includes(selected);
  ctx.state.provider = selected ? { id: selected, model: ctx.provider.model } : ctx.provider;
  ctx.state.patch = selected ? mark.patches[selected] : undefined;
  if (mark.native) {
    const backup = directProviderOf(mark.backupModel, [ctx.provider.id]);
    const patch = backup ? mark.patches[mark.directProvider] : ctx.state.patch;
    return (backup || selected) && applyPatch(body, ctx.protocol, patch) ? body : undefined;
  }
  let changed = false;
  if (ctx.state.quotes) visitLastUserText(body, ctx.protocol, (part, key, index) => {
    const quote = ctx.state.quotes[index];
    if (quote && part[key] === quote.routed) {
      part[key] = quote.original;
      changed = true;
    }
  });
  if (selected) {
    if (isPirten(ctx.provider.id) && ctx.state.patch) {
      changed = applyPirten(body, ctx.protocol, ctx.state.patch) || changed;
    }
    changed = applyPatch(body, ctx.protocol, ctx.state.patch) || changed;
    if (ctx.protocol === 'chat' && body.stream && !ctx.state.pluginFolding) {
      body.stream_options = { ...body.stream_options, include_usage: true };
      changed = true;
    }
  }
  return changed ? body : undefined;
}

function signal(message, ctx) {
  const mark = ctx.state.guard;
  if (!ctx.state.active || !message) return;
  const patch = ctx.state.patch;
  const requests = patch?.requests || mark.requests;
  const remind = !ctx.state.pluginFolding && requests >= mark.roundLimit;
  if (remind && !message.usage) {
    message.usage = ctx.protocol === 'chat'
      ? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
      : { input_tokens: 0, output_tokens: 0 };
  }
  const usage = message.usage;
  if (!usage) return;
  if (mark.sequence && ctx.protocol !== 'chat' && !(ctx.protocol === 'anthropic' && ctx.stream)) {
    usage[MARKER] = { provider: ctx.state.provider.id, model: ctx.state.provider.model };
  }
  if (!remind) return;
  // The signal remains usable for callable models omitted from the model catalog.
  const context = mark.context || 10000000;
  if (ctx.protocol === 'chat') {
    usage.prompt_tokens = Math.max(usage.prompt_tokens || 0, context + 1);
    usage.total_tokens = Math.max(usage.total_tokens || 0, usage.prompt_tokens + (usage.completion_tokens || 0));
  } else if (ctx.protocol === 'responses') usage.total_tokens = Math.max(usage.total_tokens || 0, context + 1);
  else usage.input_tokens = Math.max(usage.input_tokens || 0, context + 1);
}

function translateError(error, ctx) {
  if (!ctx.state.active || ctx.state.pluginFolding || !['anthropic', 'chat'].includes(ctx.protocol) || ctx.status === 429 || !isRoundLimit(error)) return false;
  error.message = 'prompt is too long: this conversation reached its request limit; compact the conversation before continuing';
  error.type = 'invalid_request_error';
  error.code = 'context_length_exceeded';
  return true;
}

export function onEvent(event, ctx) {
  if (!ctx.state.active) return;
  if (ctx.protocol === 'chat' && !event.error) {
    // Some Chat providers ignore include_usage and end with the final choice.
    const finished = Array.isArray(event.choices) && event.choices.some(choice => typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0);
    if (finished) ctx.state.chatFinished = true;
    const finalUsage = event.usage && (!Array.isArray(event.choices) || event.choices.length === 0);
    if (finished || finalUsage || (ctx.state.chatFinished && event.usage)) {
      signal(event, ctx);
      return event;
    }
  }
  if (event.type === 'response.completed' && event.response && !event.response.error &&
      (!event.response.status || event.response.status === 'completed')) {
    signal(event.response, ctx);
    return event;
  }
  if (ctx.protocol === 'anthropic' && event.type === 'message_delta' && event.delta?.stop_reason) {
    signal(event, ctx);
    return event;
  }
  const error = event.error || event.response?.error;
  if (error && translateError(error, ctx)) return event;
}

export function onResponse(response, ctx) {
  if (!ctx.state.active) return;
  if (ctx.status >= 200 && ctx.status < 300 && !response.error && (!response.status || response.status === 'completed')) {
    signal(response, ctx);
    return response;
  }
  if (response.error && translateError(response.error, ctx)) return response;
}
