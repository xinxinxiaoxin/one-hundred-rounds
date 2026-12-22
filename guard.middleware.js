import { MARKER, markerFrom, compacting, isRoundLimit, CODEX_COMPACT, CLAUDE_COMPACT, optionsOf, handles, directProviderOf, historyReplies, itemsOf } from './lib/policy.js';
import { applySummary, localCut } from './lib/history.js';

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
    delete body.previous_response_id;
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
  if (requests < options.roundLimit) return;
  const patches = {};
  if (requests >= options.fallbackAt) {
    const cut = localCut(itemsOf(body, ctx.protocol));
    const remaining = historyReplies(body, ctx.protocol, cut) + 1;
    for (const id of options.providers) {
      // The middleware runtime lacks node:crypto. These are only cache window IDs.
      const session = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, letter => {
        const digit = Math.floor(Math.random() * 16);
        return (letter === 'x' ? digit : (digit & 3) | 8).toString(16);
      });
      patches[id] = { session, requests: remaining, compact: cut ? { local: true, cut } : undefined };
    }
  }
  return { providers: options.providers, roundLimit: options.roundLimit, requests, patches };
}

export function onRequest(body, ctx) {
  const mark = markerFrom(body) || historyGuard(body, ctx);
  if (!mark) return;
  delete body[MARKER];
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
  const selected = mark.providers.includes(ctx.provider.id);
  ctx.state.active = !mark.native && selected;
  ctx.state.provider = ctx.provider;
  ctx.state.patch = mark.patches[ctx.provider.id];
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
    changed = applyPatch(body, ctx.protocol, ctx.state.patch) || changed;
    if (ctx.protocol === 'chat' && body.stream) {
      body.stream_options = { ...body.stream_options, include_usage: true };
      changed = true;
    }
  }
  return changed ? body : undefined;
}

function signal(usage, ctx) {
  const mark = ctx.state.guard;
  if (!ctx.state.active || !usage) return;
  const patch = ctx.state.patch;
  const requests = patch?.requests || mark.requests;
  if (mark.sequence && !(ctx.protocol === 'anthropic' && ctx.stream)) {
    usage[MARKER] = { provider: ctx.state.provider.id };
  }
  if (requests < mark.roundLimit) return;
  // The signal remains usable for callable models omitted from the model catalog.
  const context = mark.context || 10000000;
  if (ctx.protocol === 'chat') {
    usage.prompt_tokens = Math.max(usage.prompt_tokens || 0, context + 1);
    usage.total_tokens = Math.max(usage.total_tokens || 0, usage.prompt_tokens + (usage.completion_tokens || 0));
  } else if (ctx.protocol === 'responses') usage.total_tokens = Math.max(usage.total_tokens || 0, context + 1);
  else usage.input_tokens = Math.max(usage.input_tokens || 0, context + 1);
}

function translateError(error, ctx) {
  if (!ctx.state.active || !['anthropic', 'chat'].includes(ctx.protocol) || ctx.status === 429 || !isRoundLimit(error)) return false;
  error.message = 'prompt is too long: this conversation reached its request limit; compact the conversation before continuing';
  error.type = 'invalid_request_error';
  error.code = 'context_length_exceeded';
  return true;
}

export function onEvent(event, ctx) {
  if (!ctx.state.active) return;
  if (ctx.protocol === 'chat' && event.usage) { signal(event.usage, ctx); return event; }
  if (event.type === 'response.completed' && event.response && !event.response.error &&
      (!event.response.status || event.response.status === 'completed')) {
    signal(event.response.usage, ctx);
    return event;
  }
  if (event.type === 'message_start') { signal(event.message?.usage, ctx); return event; }
  if (event.type === 'message_delta') { signal(event.usage, ctx); return event; }
  const error = event.error || event.response?.error;
  if (error && translateError(error, ctx)) return event;
}

export function onResponse(response, ctx) {
  if (!ctx.state.active) return;
  if (ctx.status >= 200 && ctx.status < 300 && !response.error) {
    signal(response.usage, ctx);
    return response;
  }
  if (response.error && translateError(response.error, ctx)) return response;
}
