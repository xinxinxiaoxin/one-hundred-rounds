import { randomUUID } from 'node:crypto';
import { MARKER, optionsOf, handles, directProviderOf, hookWaitMs, compacting, historyReplies, windowIdentity, itemsOf, markerFrom } from './lib/policy.js';
import { createStore, digest } from './lib/state.mjs';
import { modelContext, summarize, matchesSummary, applySummary, summaryPrefix, localFold } from './lib/compact.mjs';

const store = createStore();
const groupSummaries = new Map();
const contexts = new Map();

async function withinBudget(work, signal, fallback) {
  if (signal.aborted) return fallback;
  let cancel;
  const expired = new Promise(resolve => {
    cancel = () => resolve(fallback);
    signal.addEventListener('abort', cancel, { once: true });
  });
  try { return await Promise.race([work, expired]); }
  finally { signal.removeEventListener('abort', cancel); }
}

// Share the lookup across simultaneous turns. A slow catalog must not hold up the task.
function contextFor(model, deadline, signal) {
  const waitMs = Math.min(150, Math.floor((deadline - Date.now()) / 2));
  if (waitMs <= 0) return 0;
  let cached = contexts.get(model);
  if (!cached || Date.now() - cached.at >= 60000) {
    if (contexts.size >= 512) contexts.delete(contexts.keys().next().value);
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(1000)]);
    const value = modelContext(model, timeout).catch(() => {
      contexts.delete(model);
      return 0;
    });
    cached = { value, at: Date.now() };
    contexts.set(model, cached);
  }
  return withinBudget(cached.value, AbortSignal.any([signal, AbortSignal.timeout(waitMs)]), 0);
}

// Only the cut and optional summary cross into Magpie's middleware. Large tool
// outputs and images stay in the original request until a provider is selected.
function patchFor(state, history) {
  const compact = state.compact;
  const { body, protocol, replies } = history;
  const remaining = compact ? historyReplies(body, protocol, compact.cut) : replies;
  return {
    requests: Math.max(state.requests, remaining),
    session: state.upstreamSession,
    compact,
  };
}

function newSession() {
  return { requests: 0, upstreamSession: randomUUID() };
}

function matchingState(state, history) {
  if (!Number.isSafeInteger(state?.requests) || state.requests < 0) return newSession();
  const compact = state.compact;
  if (compact) {
    const key = compact.prefix + '/' + compact.cut + (compact.local ? '/local' : '/summary');
    if (!history.matches.has(key)) history.matches.set(key, matchesSummary(history.items, compact));
    if (!history.matches.get(key)) return newSession();
  }
  state.upstreamSession ||= randomUUID();
  return state;
}

function folded(history) {
  history.fold ||= localFold(history.items, history.protocol);
  return history.fold;
}

function compactedState(history, summary) {
  const state = newSession();
  // Session-only turns can have no earlier reply to replace. In particular,
  // keep a Responses continuation's previous_response_id in this case.
  if (summary.cut && history.replies) state.compact = summary;
  return state;
}

async function directSummary(history, ctx, state, model, deadline) {
  // Leave time to fold and commit locally, including when the backup never replies.
  const remaining = deadline - Date.now();
  const timeout = remaining - Math.max(30, Math.min(1000, Math.ceil(remaining / 4)));
  const previouslyDenied = state.summaryModel === model && state.error?.startsWith('摘要失败 (403)');
  if (model && history.replies && !previouslyDenied && timeout > 0) {
    const timer = AbortSignal.timeout(Math.min(8000, timeout));
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, timer]) : timer;
    try {
      const work = summarize(history.body, ctx.protocol, state.compact, model, signal);
      const result = await withinBudget(work, signal);
      if (result && (result.local || matchesSummary(history.items, result))) return result;
    } catch {
      // A summary outage must not turn into an error on the user's task request.
      console.warn('one hundred rounds 备用摘要不可用，已改用本地折叠。');
    }
  }
  return folded(history);
}

async function prepareDirect(window, history, ctx, mark, options, deadline) {
  const id = mark.directProvider;
  let state = matchingState(window.providers[id], history);
  let patch = patchFor(state, history);
  if (mark.native) {
    if (options.backupModel && (window.failed || patch.requests >= options.roundLimit)) mark.backupModel = options.backupModel;
  } else {
    if (patch.requests + 1 >= options.fallbackAt) {
      const summary = await directSummary(history, ctx, state, options.backupModel, deadline);
      state = compactedState(history, summary);
      patch = patchFor(state, history);
    }
    state.requests = ++patch.requests;
    delete window.failed;
  }
  window.providers[id] = state;
  mark.patches[id] = patch;
  mark.requests = patch.requests;
}

// Magpie rebuilds streamed Chat usage and drops provider reports. Count the
// group's turns at dispatch, using one local cut and separate provider sessions.
function prepareChatGroup(window, history, mark, options) {
  let state = matchingState(window.chat, history);
  let patch = patchFor(state, history);
  if (!mark.native && patch.requests + 1 >= options.fallbackAt) {
    state = compactedState(history, folded(history));
    patch = patchFor(state, history);
  }
  if (window.chat !== state) window.providers = {};
  window.chat = state;
  if (!mark.native) state.requests = ++patch.requests;
  for (const id of options.providers) {
    const member = window.providers[id] ||= newSession();
    mark.patches[id] = { ...patch, session: member.upstreamSession };
  }
}

function prepareGroup(window, history, mark, options) {
  window.requests = Number.isSafeInteger(window.requests) ? window.requests + 1 : 1;
  mark.sequence = window.requests;
  for (const id of options.providers) {
    const current = window.providers[id] ||= newSession();
    let member = matchingState(current.proposed || current, history);
    let patch = patchFor(member, history);
    if (mark.native) {
      mark.patches[id] = patch;
      continue;
    }
    // Keep the last confirmed session until this member actually answers. The
    // tentative one also bounds the count when usage reports never arrive.
    if (Math.max(patch.requests, member.requests + (member.pending || 0)) + 1 >= options.fallbackAt) {
      member = compactedState(history, folded(history));
      patch = patchFor(member, history);
    }
    if (member !== current) current.proposed = member;
    member.pending = (member.pending || 0) + 1;
    patch.confirmed = patch.requests + 1;
    patch.requests = Math.max(patch.confirmed, member.requests + member.pending);
    mark.patches[id] = patch;
  }
}

export async function onRequest(body, ctx) {
  const options = optionsOf(ctx.options);
  if (!handles(body, ctx, options)) return;
  const directProvider = directProviderOf(body.model, options.providers);
  const key = digest(windowIdentity(body, ctx));
  const legacyKey = ctx.protocol === 'responses' && body.client_metadata?.['x-codex-window-id']
    ? () => digest(windowIdentity(body, ctx, true)) : undefined;
  const budget = hookWaitMs(ctx.options);
  const deadline = Date.now() + budget;
  const timer = AbortSignal.timeout(budget);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timer]) : timer;
  if (signal.aborted) return;
  try {
    const work = store.update(key, async window => {
      signal.throwIfAborted();
      const protocol = ctx.protocol;
      const history = { body, protocol, items: itemsOf(body, protocol), replies: historyReplies(body, protocol), matches: new Map() };
      const mark = { key, native: compacting(body, ctx), providers: options.providers, roundLimit: options.roundLimit, patches: {}, context: 0, directProvider };
      if (directProvider) await prepareDirect(window, history, ctx, mark, options, deadline);
      else if (protocol === 'chat') prepareChatGroup(window, history, mark, options);
      else prepareGroup(window, history, mark, options);
      if (!mark.native && Object.values(mark.patches).some(patch => patch.requests >= options.roundLimit)) {
        mark.context = await contextFor(body.model, deadline, signal);
      }
      signal.throwIfAborted();
      return { ...body, [MARKER]: mark };
    }, legacyKey);
    return await withinBudget(work, signal);
  } catch (error) {
    // The synchronous middleware can still protect the visible history.
    console.warn('one hundred rounds 使用当前历史估算轮次。', error.code || error.name);
  }
}

// Only a confirmed, successful group member may send history to the configured
// backup. If its reply is late the next turn already has a local fallback.
function scheduleSummary(mark, state, provider, request, protocol, options) {
  const key = mark.key + '/' + provider;
  const model = options.backupModel;
  const original = itemsOf(request, protocol);
  const current = groupSummaries.get(key);
  if (current) {
    if (current.session === state.upstreamSession && current.model === model && matchesSummary(original, current.source)) return;
    groupSummaries.delete(key);
    current.controller.abort();
  }
  if (!model || state.requests < options.fallbackAt - 1 || !historyReplies(request, protocol)) return;
  const effective = state.compact ? applySummary(original, state.compact) : original;
  const source = summaryPrefix(original, effective, protocol);
  const job = { model, source, session: state.upstreamSession, controller: new AbortController() };
  groupSummaries.set(key, job);
  const signal = AbortSignal.any([job.controller.signal, AbortSignal.timeout(8000)]);
  summarize(request, protocol, state.compact, model, signal).then(summary => {
    if (signal.aborted || groupSummaries.get(key) !== job || !matchesSummary(original, summary)) return;
    return store.update(mark.key, latest => {
      const member = latest.providers[provider];
      if (signal.aborted || groupSummaries.get(key) !== job || member?.upstreamSession !== job.session || member.proposed) return;
      latest.providers[provider] = {
        ...newSession(), compact: summary, lastSequence: member.lastSequence,
        requests: historyReplies(request, protocol, summary.cut),
      };
    });
  }).catch(error => {
    if (!job.controller.signal.aborted) console.warn('one hundred rounds 路由组摘要不可用，将使用本地折叠。', error.code || error.name);
  }).finally(() => {
    if (groupSummaries.get(key) === job) groupSummaries.delete(key);
  });
}

export async function onResponse(reply, ctx) {
  const request = ctx.request || {};
  const mark = markerFrom(request);
  if (!mark?.key || mark.native || ctx.protocol === 'chat') return;
  const options = optionsOf(ctx.options);
  if (!options.enabled) return;
  if (mark.directProvider) {
    // The request already committed the count. A successful reply needs no I/O.
    if (!options.backupModel || ctx.success !== false || !options.providers.includes(mark.directProvider)) return;
    const patch = mark.patches[mark.directProvider];
    return store.update(mark.key, window => {
      const state = window.providers[mark.directProvider];
      if (state?.upstreamSession === patch.session && state.requests === patch.requests) window.failed = true;
    });
  }
  const provider = reply?.usage?.[MARKER]?.provider;
  if (!options.providers.includes(provider)) return;
  if (!mark.patches[provider]) return;
  await store.update(mark.key, window => {
    for (const [id, patch] of Object.entries(mark.patches)) {
      const current = window.providers[id];
      const state = current?.upstreamSession === patch.session ? current : current?.proposed;
      if (!state?.pending || state.upstreamSession !== patch.session) continue;
      state.pending--;
      if (id !== provider) {
        if (state !== current && !state.pending) delete current.proposed;
        continue;
      }
      window.providers[id] = state;
      // Only the confirmed estimate enters durable counts. Reservations for
      // other concurrent attempts may still be released by their own replies.
      state.requests = Math.max(state.requests + 1, patch.confirmed);
      if (mark.sequence <= state.lastSequence) continue;
      state.lastSequence = mark.sequence;
      if (ctx.success !== false) scheduleSummary(mark, state, id, request, ctx.protocol, options);
    }
  });
}
