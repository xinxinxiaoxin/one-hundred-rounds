import { MARKER, markerFrom, compacting, isRoundLimit, SUMMARY_PREFIX, CODEX_COMPACT } from './lib/policy.js';

export const events = ['response.completed', 'response.failed', 'error', 'message_start', 'message_delta'];

export function onRequest(body, ctx) {
  const mark = markerFrom(body);
  if (!mark) return;
  delete body[MARKER];
  if (mark.hold) return ctx.reject(mark.hold.status, mark.hold.message);
  if (mark.native) {
    body.model = mark.backupModel;
    return body;
  }
  ctx.state.guard = mark;
  // A quoted compaction instruction in Codex's summary must not route as a new compaction.
  if (!compacting(body, ctx) && Array.isArray(body.input)) {
    const saved = [];
    for (const item of body.input) {
      if (item.role !== 'user') continue;
      const shadow = text => {
        if (typeof text !== 'string' || !text.startsWith(SUMMARY_PREFIX) || !text.includes(CODEX_COMPACT)) return text;
        const routed = text.split(CODEX_COMPACT).join('CONTEXT CHECKPOINT SUMMARY');
        saved.push({ routed, original: text });
        return routed;
      };
      if (typeof item.content === 'string') item.content = shadow(item.content);
      else if (Array.isArray(item.content)) for (const part of item.content) if (part.text) part.text = shadow(part.text);
    }
    ctx.state.quotes = saved;
  }
  return body;
}

export function onProvider(body, ctx) {
  const mark = ctx.state.guard;
  if (!mark) return;
  ctx.state.active = mark.providers.includes(ctx.provider.id);
  ctx.state.provider = ctx.provider;
  ctx.state.patch = mark.patches[ctx.provider.id];
  let changed = false;
  const saved = ctx.state.quotes || [];
  for (const item of body.input || []) {
    if (item.role !== 'user') continue;
    const restore = text => saved.find(entry => entry.routed === text)?.original || text;
    if (typeof item.content === 'string') item.content = restore(item.content);
    else if (Array.isArray(item.content)) for (const part of item.content) if (part.text) part.text = restore(part.text);
    changed ||= saved.length > 0;
  }
  if (ctx.state.active && ctx.state.patch?.items) {
    body[ctx.protocol === 'responses' ? 'input' : 'messages'] = ctx.state.patch.items;
    delete body.previous_response_id;
    changed = true;
  }
  return changed ? body : undefined;
}

function signal(usage, ctx) {
  const mark = ctx.state.guard;
  if (!ctx.state.active || !usage) return;
  const patch = ctx.state.patch;
  const requests = patch?.requests || mark.requests;
  usage[MARKER] = { provider: ctx.state.provider.id, model: `${ctx.state.provider.id}/${ctx.state.provider.model}`, requests, compacted: patch?.compacted === true };
  if (requests < mark.roundLimit || !mark.context) return;
  if (ctx.protocol === 'responses') {
    usage.total_tokens = Math.max(usage.total_tokens || 0, mark.context + 1);
  } else {
    usage.input_tokens = Math.max(usage.input_tokens || 0, mark.context + 1);
  }
}

function translateError(error, ctx) {
  if (!ctx.state.active || ctx.protocol !== 'anthropic' || !isRoundLimit(error)) return false;
  error.message = 'prompt is too long: this conversation reached its request limit; compact the conversation before continuing';
  error.type = 'invalid_request_error';
  error.code = 'context_length_exceeded';
  return true;
}

export function onEvent(event, ctx) {
  if (event.type === 'response.completed' && event.response?.status === 'completed') {
    signal(event.response.usage, ctx);
    return event;
  }
  if (event.type === 'message_start') { signal(event.message?.usage, ctx); return event; }
  if (event.type === 'message_delta') { signal(event.usage, ctx); return event; }
  const error = event.error || event.response?.error;
  if (error && translateError(error, ctx)) return event;
}

export function onResponse(response, ctx) {
  if (ctx.status >= 200 && ctx.status < 300 && !response.error) {
    signal(response.usage, ctx);
    return response;
  }
  if (response.error && translateError(response.error, ctx)) return response;
}
