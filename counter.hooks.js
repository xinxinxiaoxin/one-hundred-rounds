import { randomUUID } from 'node:crypto';
import { MARKER, optionsOf, policyFor, handles, directProviderOf, selectedProvider, hookWaitMs, compacting, historyReplies, windowIdentity, identifiedWindow, itemsOf, markerFrom, isPirten } from './lib/policy.js';
import { hasInitialTask, pirtenBudget, pirtenItems, pirtenText, pirtenThreshold } from './lib/pirten.js';
import { createStore, digest } from './lib/state.mjs';
import { modelContext, summarize, matchesSummary, matchesPrefix, protectedCompaction, applySummary, summaryPrefix, localFold } from './lib/compact.mjs';
import { detectRejection } from './lib/limit.mjs';
import { byteBound, contextFold, countText } from './lib/tokens.mjs';
import { contextTokens } from './lib/context.js';
import { modelHandoff } from './lib/handoff.mjs';
import { requestUA, summaryUA } from './lib/user-agent.mjs';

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
function patchFor(state, history, policy) {
  const compact = state.compact;
  const { body, protocol, replies } = history;
  const remaining = compact ? historyReplies(body, protocol, compact.cut) : replies;
  const pinnedBatch = compact?.local && remaining + 1 >= policy.fallbackAt
    && folded(history, policy).cut === compact.cut;
  return {
    requests: pinnedBatch ? state.requests : Math.max(state.requests, remaining),
    session: state.upstreamSession,
    compact: compact?.local && !compact.textLimit && remaining === replies ? undefined : compact,
  };
}

function newSession() {
  return { requests: 0, upstreamSession: randomUUID() };
}

function matchingState(state, history, policy) {
  if (!Number.isSafeInteger(state?.requests) || state.requests < 0) return newSession();
  if (state.ready && Boolean(state.ready.local) !== policy.useHandoff) delete state.ready;
  if (!policy.localContextK && ['context-usage', 'context-limit'].includes(state.exhausted)) delete state.exhausted;
  const compact = state.compact;
  if (compact) {
    const key = compact.prefix + '/' + compact.cut + '/' + (compact.through || 0) + (compact.local ? '/local' : '/summary');
    if (!history.matches.has(key)) history.matches.set(key, matchesSummary(history.items, compact));
    if (!history.matches.get(key)) return newSession();
    // Re-evaluate the full client history for a local cut saved under the old 97 rule.
    if (compact.local && !compact.trigger && !compact.handoff) delete state.compact;
    if (policy.pluginFolding && state.compact && !compact.handoff) {
      const { prefix, cut, ignoreCacheHints, triggeredAt, trigger } = compact;
      state.compact = { prefix, cut, ignoreCacheHints, triggeredAt, trigger, local: true, handoff: true };
    }
    if (compact.local && state.compact) compact.handoff = true;
    if (compact.local && compact.text && policy.summaryMethod === 'code') {
      delete compact.text;
      delete compact.model;
    }
  }
  state.upstreamSession ||= randomUUID();
  return state;
}

function folded(history, policy) {
  if (!history.folds.has(policy.fallbackAt)) {
    history.folds.set(policy.fallbackAt, localFold(history.items, history.protocol, policy.fallbackAt));
  }
  return history.folds.get(policy.fallbackAt);
}

function contextPlan(history, policy, state, patch) {
  const forced = state.exhausted === 'context-limit' || state.exhausted === 'context-usage';
  return contextFold(history, policy, patch.compact, forced);
}

function compactedState(history, summary, exhausted, policy) {
  const state = newSession();
  // Session-only turns can have no earlier reply to replace. In particular,
  // keep a Responses continuation's previous_response_id in this case.
  if (history.replies && (summary.cut || summary.local)) {
    const trigger = exhausted === true ? 'provider-limit' : exhausted || summary.trigger || `round-${policy.fallbackAt}`;
    state.compact = { ...summary, triggeredAt: Date.now(), trigger };
    if (summary.local) state.compact.handoff = true;
  }
  return state;
}

function handoffModel(policy, current) {
  return policy.summaryMethod === 'current' ? current : policy.backupModel;
}

function summaryTimeout(policy) {
  return policy.useHandoff ? 24000 : 8000;
}

async function generateSummary({ body, ctx, previous, plan, policy, model, signal }) {
  const userAgent = await summaryUA(ctx);
  signal.throwIfAborted();
  const { protocol } = ctx;
  if (!policy.useHandoff) return summarize({ body, protocol, previous, model, signal, fallbackAt: policy.fallbackAt, userAgent });
  const modelWindow = await contextFor(model, Date.now() + 300, signal);
  const context = policy.localContextK * 1000 || (policy.summaryMethod === 'current' ? modelWindow : 0);
  return modelHandoff({ body, protocol, previous, plan, context, modelWindow, model, signal, userAgent });
}

async function directSummary(history, ctx, state, policy, deadline, plan) {
  const model = handoffModel(policy, history.body.model);
  const fallback = plan || folded(history, policy);
  if (!model || (!fallback.cut && !fallback.textLimit)) return fallback;
  // Leave time to fold and commit locally, including when the backup never replies.
  const remaining = deadline - Date.now();
  const timeout = remaining - Math.max(30, Math.min(1000, Math.ceil(remaining / 4)));
  const previouslyDenied = state.summaryModel === model && state.error?.startsWith('摘要失败 (403)');
  if (history.replies && !previouslyDenied && timeout > 0) {
    const timer = AbortSignal.timeout(Math.min(summaryTimeout(policy), timeout));
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, timer]) : timer;
    try {
      const work = generateSummary({ body: history.body, ctx, previous: state.compact, plan: fallback, policy, model, signal });
      const result = await withinBudget(work, signal);
      if (result && (result.local || matchesSummary(history.items, result))) return result;
    } catch {
      // A summary outage must not turn into an error on the user's task request.
      console.warn('one hundred rounds 模型摘要不可用，已改用本地摘录。');
    }
  }
  return fallback;
}

// Persist only the cut and size limits. A restart rebuilds the same opening
// from the matching client history without saving the task text on disk.
const pirtenOpenings = new Map();
function pirtenOpening(state, items) {
  const { handoff, upstreamSession } = state;
  let text = pirtenOpenings.get(upstreamSession);
  if (!text) {
    text = pirtenText(items.slice(0, handoff.cut), handoff, countText);
    if (pirtenOpenings.size >= 64) pirtenOpenings.delete(pirtenOpenings.keys().next().value);
    pirtenOpenings.set(upstreamSession, text);
  }
  return { cut: handoff.cut, text };
}

function preparePirten(id, window, history, mark, options) {
  const { body, protocol, items, replies } = history;
  const threshold = pirtenThreshold(options);
  const current = window.providers[id] ||= { requests: 0 };
  let state = current.proposed || current;
  if (mark.native) {
    mark.patches[id] = { requests: state.requests, session: state.upstreamSession };
    return;
  }
  const reference = protocol === 'responses' && (body.previous_response_id || body.conversation);
  const delta = reference && (!replies || !hasInitialTask(items));
  if (state.handoff && !delta && !matchesPrefix(items, state.handoff)) state = { requests: 0 };
  let opening = state.handoff && !delta ? pirtenOpening(state, items) : undefined;
  const start = opening?.cut || 0;
  const remaining = start ? historyReplies(body, protocol, start) : replies;
  const reserved = state.reservedRequests ?? ((state.requests || 0) + (state.pending || 0));
  const next = Math.max(reserved, remaining) + 1;
  const visible = opening ? pirtenItems(items, protocol, opening) : items;
  const usage = state.exhausted === 'context-usage' && state.threshold === threshold;
  const full = threshold && (usage || state.exhausted === 'context-limit' ||
    (byteBound(history, visible) >= threshold && contextTokens(body, visible, countText) >= threshold));
  const due = next >= options.localAt || full;
  const reset = due && !delta && items.length > start && hasInitialTask(items)
    && !items.some(item => protectedCompaction(item) || item.type === 'item_reference');
  const patch = {};
  if (reset) {
    const trigger = state.exhausted || (full ? 'context-' + threshold / 1000 + 'k' : 'round-' + options.localAt);
    state = newSession();
    state.handoff = localFold(items, protocol, options.localAt, {
      cut: items.length, trigger, triggeredAt: Date.now(), ...pirtenBudget(history, threshold, countText),
    });
    opening = pirtenOpening(state, items);
  } else if (due) {
    // Hidden or signed context must stay with the client that can resolve it.
    patch.manual = true;
  }
  patch.requests = reset ? 1 : next;
  patch.session = state.upstreamSession;
  if (opening) patch.opening = opening;
  if (delta && state.handoff) patch.continuation = true;
  state.threshold = threshold;
  delete state.exhausted;
  delete state.excerpt;
  delete state.compact;
  mark.patches[id] = patch;
  if (mark.directProvider) {
    window.providers[id] = state;
    mark.requests = state.requests = patch.requests;
  } else {
    if (state !== current) current.proposed = state;
    patch.confirmed = reset ? 1 : Math.max(state.requests || 0, remaining) + 1;
    state.reservedRequests = patch.requests;
    state.pending = (state.pending || 0) + 1;
  }
}

async function prepareDirect(id, window, history, ctx, mark, options, deadline) {
  if (isPirten(id)) {
    // A repeated opening message alone cannot identify a session. Only
    // stop retries on an identified window after an actual refusal.
    if (!mark.native && window.providers[id]?.exhausted === 'provider-limit' && identifiedWindow(history.body, ctx)) {
      mark.pirtenLimit = true;
      return;
    }
    return preparePirten(id, window, history, mark, options);
  }
  let state = matchingState(window.providers[id], history, options);
  let patch = patchFor(state, history, options);
  if (mark.native) {
    if (state.exhausted) patch.session = randomUUID();
    if (!options.pluginFolding && options.backupModel && (state.exhausted || patch.requests >= options.roundLimit)) {
      mark.backupModel = options.backupModel;
    }
  } else {
    const due = state.exhausted || patch.requests + 1 >= options.fallbackAt;
    const plan = contextPlan(history, options, state, patch);
    if (due || (plan && history.replies)) {
      const summary = await directSummary(history, ctx, state, options, deadline, plan);
      state = compactedState(history, summary, state.exhausted, options);
      patch = patchFor(state, history, options);
    }
    if (!history.replies && plan) patch.compact = plan;
    state.requests = ++patch.requests;
  }
  window.providers[id] = state;
  mark.patches[id] = patch;
  mark.requests = patch.requests;
}

function fitPreparedHandoff(ready, plan, history, policy) {
  if (!plan) return ready;
  const compact = plan.textLimit
    ? { ...plan, cut: ready.cut, model: ready.model, text: ready.text }
    : { ...ready, trigger: plan.trigger };
  const visible = applySummary(history.items, compact);
  if (contextTokens(history.body, visible, countText) < policy.localContextK * 1000) return compact;
}

function prepareGroup(window, history, mark, options) {
  window.requests = Number.isSafeInteger(window.requests) ? window.requests + 1 : 1;
  mark.sequence = window.requests;
  for (const id of options.providers) {
    if (isPirten(id)) {
      preparePirten(id, window, history, mark, options);
      continue;
    }
    const policy = policyFor(options, id);
    const current = window.providers[id] ||= newSession();
    let member = matchingState(current.proposed || current, history, policy);
    let patch = patchFor(member, history, policy);
    if (mark.native) {
      if (member.exhausted) patch.session = randomUUID();
      mark.patches[id] = patch;
      continue;
    }
    // History may already include replies whose provider reports were lost.
    // Older versions saved only the confirmed and pending counts separately.
    const reserved = member.reservedRequests ?? (member.requests + (member.pending || 0));
    let requests = Math.max(patch.requests, reserved);
    const due = member.exhausted || requests + 1 >= policy.fallbackAt;
    const plan = contextPlan(history, policy, member, patch);
    if (due || (plan && history.replies)) {
      const ready = member.ready;
      const job = policy.useHandoff && groupSummaries.get(mark.key + '/' + id);
      const pending = job && !job.enrich && !member.exhausted && job.session === member.upstreamSession
        && job.fallbackAt === policy.fallbackAt && job.method === policy.summaryMethod
        && job.model === handoffModel(policy, job.model) && matchesSummary(history.items, job.source);
      const expected = handoffModel(policy, ready?.model);
      const usable = expected && ready?.model === expected && (ready.fallbackAt ?? 100) === policy.fallbackAt
        && (!policy.useHandoff || ready.localSummary === policy.summaryMethod)
        && matchesSummary(history.items, ready);
      const previous = usable ? ready : member.compact;
      const candidate = usable ? ready : pending && job.source;
      const preparedFold = candidate && fitPreparedHandoff(candidate, plan, history, policy);
      const prepared = preparedFold || (!plan && member.summaryRequested === policy.fallbackAt);
      const summary = preparedFold || plan || folded(history, policy);
      member = compactedState(history, summary, member.exhausted, policy);
      patch = patchFor(member, history, policy);
      if (pending && !usable && preparedFold && patch.compact) {
        job.rollover = member.upstreamSession;
        job.rolloverPrefix = patch.compact.prefix;
      }
      if (policy.useHandoff && policy.summaryMethod !== 'code' && !prepared && patch.compact && !patch.compact.text && history.protocol !== 'chat') {
        member.pendingHandoff = { previous: previous?.text ? previous : undefined };
      }
      requests = patch.requests;
    }
    if (!history.replies && plan) patch.compact = plan;
    if (member !== current) current.proposed = member;
    member.pending = (member.pending || 0) + 1;
    patch.confirmed = patch.requests + 1;
    patch.requests = requests + 1;
    member.reservedRequests = patch.requests;
    mark.patches[id] = patch;
  }
}

export async function onRequest(body, ctx) {
  const options = optionsOf(ctx.options);
  if (!handles(body, ctx, options)) return;
  const directProvider = directProviderOf(body.model, options.providers);
  const key = digest(windowIdentity(body, ctx));
  // A Claude assignment gets a distinct tool ID only after the first reply.
  // Adopt its pre-tool window once, then keep siblings on separate keys.
  const codexWindow = ctx.protocol === 'responses' && body.client_metadata?.['x-codex-window-id'];
  const claudeChild = ctx.protocol === 'anthropic' && ctx.kind === 'subagent';
  const legacyKey = codexWindow || claudeChild ? () => digest(windowIdentity(body, ctx, true)) : undefined;
  const budget = hookWaitMs(ctx.options);
  const deadline = Date.now() + budget;
  const timer = AbortSignal.timeout(budget);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timer]) : timer;
  if (signal.aborted) return;
  try {
    const work = store.update(key, async window => {
      signal.throwIfAborted();
      const protocol = ctx.protocol;
      const history = {
        body, protocol, items: itemsOf(body, protocol), replies: historyReplies(body, protocol),
        matches: new Map(), folds: new Map(),
      };
      const mark = {
        key, native: compacting(body, ctx), providers: options.providers, localProviders: options.localProviders,
        roundLimit: options.roundLimit, localContextK: options.localContextK, patches: {}, context: 0, directProvider,
      };
      if (protocol === 'chat' && window.chat) {
        for (const member of Object.values(window.providers)) {
          member.requests = window.chat.requests;
          member.compact = window.chat.compact;
        }
        delete window.chat;
      }
      if (directProvider) await prepareDirect(directProvider, window, history, ctx, mark, policyFor(options, directProvider), deadline);
      else prepareGroup(window, history, mark, options);
      if (!mark.native && Object.entries(mark.patches).some(([id, patch]) => !options.localProviders.includes(id) && patch.requests >= options.roundLimit)) {
        mark.context = await contextFor(body.model, deadline, signal);
      }
      signal.throwIfAborted();
      return { ...body, [MARKER]: mark };
    }, legacyKey);
    const request = await withinBudget(work, signal);
    if (request && ctx.state) {
      const userAgent = !directProvider && requestUA(ctx);
      if (userAgent) ctx.state.userAgent = userAgent;
      ctx.state.dispatched = Date.now();
    }
    return request;
  } catch (error) {
    // The synchronous middleware can still protect the visible history.
    console.warn('one hundred rounds 使用当前历史估算轮次。', error.code || error.name);
  }
}

// Only a confirmed, successful group member may send history to the configured
// backup. If its reply is late the next turn already has a local fallback.
function scheduleSummary(mark, state, provider, ctx, options, actualModel) {
  const { protocol, request } = ctx;
  const key = mark.key + '/' + provider;
  let currentModel = '';
  if (typeof actualModel === 'string' && actualModel) {
    currentModel = actualModel.startsWith(provider + '/') ? actualModel : provider + '/' + actualModel;
  }
  const model = handoffModel(options, currentModel);
  const original = itemsOf(request, protocol);
  const current = groupSummaries.get(key);
  if (current) {
    if ((current.session === state.upstreamSession || current.rollover === state.upstreamSession)
        && current.model === model && current.fallbackAt === options.fallbackAt
        && matchesSummary(original, current.source)) return;
    groupSummaries.delete(key);
    current.controller.abort();
  }
  const enrich = options.useHandoff && state.pendingHandoff;
  if (!model || (!enrich && state.requests !== options.fallbackAt - 1) || !historyReplies(request, protocol)) return;
  let source;
  if (options.useHandoff) {
    source = enrich ? state.compact : localFold(original, protocol, options.fallbackAt);
    if (!source || (!source.cut && !source.textLimit)) return;
    if (!enrich) state.summaryRequested = options.fallbackAt;
  } else {
    const effective = state.compact ? applySummary(original, state.compact) : original;
    source = summaryPrefix(original, effective, protocol, options.fallbackAt);
  }
  const job = {
    model, source, enrich, method: options.summaryMethod, fallbackAt: options.fallbackAt,
    session: state.upstreamSession, controller: new AbortController(),
  };
  groupSummaries.set(key, job);
  const signal = AbortSignal.any([job.controller.signal, AbortSignal.timeout(summaryTimeout(options))]);
  const previous = enrich ? enrich.previous : state.compact;
  delete state.pendingHandoff;
  const work = generateSummary({ body: request, ctx, previous, plan: source, policy: options, model, signal });
  work.then(summary => {
    if (signal.aborted || groupSummaries.get(key) !== job || !matchesSummary(original, summary)) return;
    return store.update(mark.key, latest => {
      const member = latest.providers[provider];
      if (signal.aborted || groupSummaries.get(key) !== job || !member || !summary.text) return;
      if (enrich || job.rollover) {
        const target = member.proposed || member;
        if (target.upstreamSession === (job.rollover || job.session) && target.compact?.prefix === (job.rolloverPrefix || source.prefix) && !target.compact.text) {
          target.compact = { ...target.compact, model, text: summary.text };
        }
      }
      if (!enrich && member.upstreamSession === job.session && (!member.proposed || job.rollover)) {
        member.ready = { ...summary, fallbackAt: options.fallbackAt, localSummary: options.summaryMethod };
      }
    });
  }).catch(error => {
    if (!job.controller.signal.aborted) console.warn('one hundred rounds 路由组摘要不可用，将使用本地折叠。', error.code || error.name);
  }).finally(() => {
    if (groupSummaries.get(key) === job) groupSummaries.delete(key);
  });
}

function contextUsage(usage, provider, options, protocol) {
  if (!usage || !options.localContextK || !options.localProviders.includes(provider)) return;
  let tokens = Number(usage.input_tokens ?? usage.prompt_tokens ?? 0) + Number(usage.output_tokens ?? usage.completion_tokens ?? 0);
  if (protocol === 'anthropic') tokens += Number(usage.cache_creation_input_tokens || 0) + Number(usage.cache_read_input_tokens || 0);
  const threshold = isPirten(provider) ? pirtenThreshold(options) : options.localContextK * 1000;
  if (Math.max(tokens, Number(usage.total_tokens || 0)) >= threshold) {
    return { provider, trigger: 'context-usage' };
  }
}

export async function onResponse(reply, ctx) {
  const request = ctx.request || {};
  const mark = markerFrom(request);
  if (!mark?.key) return;
  const options = optionsOf(ctx.options);
  if (!options.enabled) return;
  const failed = ctx.success === false || Boolean(reply?.error);
  const reported = reply?.usage?.[MARKER]?.provider || mark.directProvider;
  const highUsage = !failed && !mark.native && contextUsage(reply?.usage, reported, options, ctx.protocol);
  if (!failed && !highUsage && (mark.native || mark.directProvider || !options.providers.includes(reported))) return;
  // Queue before reading the ledger so an immediate retry observes this result.
  const rejection = failed ? detectRejection(reply, ctx, mark) : highUsage;
  await store.update(mark.key, async window => {
    const recovery = await rejection;
    const provider = selectedProvider(failed ? recovery?.provider : reported, options.providers);
    if (!provider || !Object.hasOwn(mark.patches, provider)) return;
    for (const [id, patch] of Object.entries(mark.patches)) {
      const current = window.providers[id];
      const state = current?.upstreamSession === patch.session ? current : current?.proposed;
      if (!state || state.upstreamSession !== patch.session) continue;
      if (mark.native || mark.directProvider) {
        if (id !== provider || !recovery) continue;
        // A hard refusal applies even when another request in this session
        // started later. Usage reports must not clear that refusal.
        if (isPirten(id) && state.exhausted === 'provider-limit') continue;
        const hardLimit = isPirten(id) && recovery.trigger === 'provider-limit';
        if (hardLimit || state.requests <= patch.requests) state.exhausted = recovery.trigger;
        continue;
      }
      if (!state.pending) continue;
      state.pending--;
      if (!state.pending) delete state.reservedRequests;
      if (id !== provider) {
        // Release this turn even if an earlier attempt is still unreported.
        if (state.pending) state.reservedRequests--;
        if (state !== current && !state.pending) delete current.proposed;
        continue;
      }
      window.providers[id] = state;
      // Only the confirmed estimate enters durable counts. Reservations for
      // other concurrent attempts may still be released by their own replies.
      state.requests = Math.max(state.requests + 1, patch.confirmed);
      if (mark.sequence <= (state.lastSequence || 0)) continue;
      state.lastSequence = mark.sequence;
      if (recovery) state.exhausted = recovery.trigger;
      else if (ctx.protocol !== 'chat' && !isPirten(id)) scheduleSummary(mark, state, id, ctx, policyFor(options, id), reply?.usage?.[MARKER]?.model);
    }
  });
}
