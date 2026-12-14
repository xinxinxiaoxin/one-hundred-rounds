import { randomUUID } from 'node:crypto';
import { MARKER, optionsOf, handles, directProviderOf, hookWaitMs, compacting, historyReplies, windowIdentity, itemsOf, markerFrom } from './lib/policy.js';
import { createStore, digest } from './lib/state.mjs';
import { modelContext, summarize, matchesSummary, applySummary, summaryPrefix, localFold } from './lib/compact.mjs';
import { createSummaryJobs } from './lib/summary-jobs.mjs';

const store = createStore();
const jobs = createSummaryJobs();
const groupSummaries = new Map();
const contexts = new Map();

async function contextFor(model, signal, deadline) {
  const cached = contexts.get(model);
  if (cached && Date.now() - cached.at < 60000) return cached.value;
  const waitMs = Math.min(1000, Math.floor((deadline - Date.now()) / 2));
  if (waitMs <= 0) return 0;
  const timeout = AbortSignal.timeout(waitMs);
  let value;
  try { value = await modelContext(model, AbortSignal.any([signal, timeout])); }
  catch (error) { if (timeout.aborted) return 0; throw error; }
  if (contexts.size >= 512) contexts.delete(contexts.keys().next().value);
  contexts.set(model, { value, at: Date.now() });
  return value;
}

async function withinBudget(work, signal, pending) {
  if (signal.aborted) return pending;
  let cancel;
  const expired = new Promise(resolve => {
    cancel = () => resolve(pending);
    signal.addEventListener('abort', cancel, { once: true });
  });
  try { return await Promise.race([work, expired]); }
  finally { signal.removeEventListener('abort', cancel); }
}

function paused(body, message = 'one hundred rounds 正在准备会话摘要，请稍后重试。', status = 503) {
  return { ...body, [MARKER]: { hold: { status, message } } };
}

function matchingState(state, items) {
  if (state.compact && !matchesSummary(items, state.compact)) {
    return { requests: 0, model: state.model, upstreamSession: randomUUID() };
  }
  return state;
}

function patchFor(state, items, protocol, historyCount) {
  const effective = state.compact ? applySummary(items, state.compact) : undefined;
  return {
    requests: Math.max(state.requests, effective ? countReplies(effective, protocol) : historyCount),
    items: effective,
    session: state.upstreamSession,
    compacted: Boolean(state.compact),
  };
}

function countReplies(items, protocol) {
  return historyReplies({ [protocol === 'responses' ? 'input' : 'messages']: items }, protocol);
}

function clearFailure(state, model, items) {
  if (state.summaryModel !== model || Date.now() - (state.errorAt || 0) >= 60000 || (state.failedPrefix && !matchesSummary(items, state.failedPrefix))) {
    delete state.failures;
    delete state.error;
    delete state.failedPrefix;
  }
  state.summaryModel = model;
}

function recordFailure(state, message, prefix) {
  state.error = message;
  state.errorAt = Date.now();
  state.failures = (state.failures || 0) + 1;
  state.failedPrefix = prefix;
}

function acceptSummary(state, summary, original, protocol) {
  if (!matchesSummary(original, summary)) throw new Error('待压缩历史已改变，请重试。');
  const items = applySummary(original, summary);
  state.compact = summary;
  state.requests = countReplies(items, protocol);
  state.upstreamSession = randomUUID();
  delete state.error;
  delete state.failures;
  delete state.failedPrefix;
  return { items, requests: state.requests, session: state.upstreamSession, compacted: true };
}

function needsLocalFold(state, backupModel) {
  // Older versions persisted a rejected summary and blocked retries for a minute.
  return !backupModel || (state.summaryModel === backupModel && state.error?.startsWith('摘要失败 (403)'));
}

function localPatch(state, original, protocol) {
  return acceptSummary(state, localFold(original, protocol), original, protocol);
}

export async function onRequest(body, ctx) {
  const options = optionsOf(ctx.options);
  if (!handles(body, ctx, options)) return;
  const directProvider = directProviderOf(body.model, options.providers);
  const key = digest(windowIdentity(body, ctx));
  const budget = hookWaitMs(ctx.options);
  const deadline = Date.now() + budget;
  const signal = AbortSignal.any([ctx.signal || new AbortController().signal, AbortSignal.timeout(budget)]);
  const hold = directProvider ? paused(body) : undefined;
  try {
    const work = store.update(key, async window => {
      if (signal.aborted) return hold;
      const original = itemsOf(body, ctx.protocol);
      const native = compacting(body, ctx);
      const historyCount = historyReplies(body, ctx.protocol);
      const mark = { key, native, providers: options.providers, requests: historyCount + 1, roundLimit: options.roundLimit, fallbackAt: options.fallbackAt, patches: {}, context: 0, directProvider };
      if (directProvider) {
        const previous = window.providers[directProvider] || { requests: 0, model: body.model };
        const state = matchingState(previous, original);
        window.providers[directProvider] = state;
        // Clients can send their parent's session ID on independent child windows.
        state.upstreamSession ||= randomUUID();
        let patch = patchFor(state, original, ctx.protocol, historyCount);
        if (!native) {
          if (patch.requests + 1 >= options.fallbackAt && needsLocalFold(state, options.backupModel)) {
            patch = localPatch(state, original, ctx.protocol);
          } else if (patch.requests + 1 >= options.fallbackAt) {
            const summaryModel = options.backupModel;
            clearFailure(state, summaryModel, original);
            if ((state.failures || 0) >= 2) return paused(body, `one hundred rounds 摘要失败。${state.error} 请检查备用模型，或一分钟后重试。`, 400);
            const source = summaryPrefix(original, patch.items || original, ctx.protocol);
            const result = await jobs.wait(`${key}/${directProvider}/${summaryModel}/${source.prefix}`, () => summarize(body, ctx.protocol, state.compact, summaryModel, AbortSignal.timeout(180000)), signal);
            if (result.pending) return hold;
            if (result.error) {
              recordFailure(state, result.error, source);
              return paused(body, `one hundred rounds 摘要失败。${state.error}`, state.failures >= 2 ? 400 : 503);
            }
            patch = acceptSummary(state, result.summary, original, ctx.protocol);
          }
          patch.requests++;
        } else if (options.backupModel && (window.failed || patch.requests >= options.roundLimit)) {
          mark.backupModel = options.backupModel;
        }
        mark.patches[directProvider] = patch;
        mark.requests = patch.requests;
      } else {
        // Only prepare summaries after a selected group member actually answers.
        mark.sequence = ++window.requests;
        for (const id of options.providers) {
          const state = window.providers[id] ||= { requests: 0 };
          state.upstreamSession ||= randomUUID();
          const matched = matchingState(state, original);
          let patch = patchFor(matched, original, ctx.protocol, historyCount);
          if (!native && patch.requests + 1 >= options.fallbackAt && needsLocalFold(matched, options.backupModel)) {
            const folded = { ...matched };
            patch = localPatch(folded, original, ctx.protocol);
            patch.fold = folded.compact;
          }
          patch.previousSession = state.upstreamSession;
          patch.requests++;
          mark.patches[id] = patch;
        }
      }
      if (!native && (mark.requests >= options.roundLimit || Object.values(mark.patches).some(patch => patch.requests >= options.roundLimit))) {
        try { mark.context = await contextFor(body.model, signal, deadline); }
        catch (error) { console.warn(`one hundred rounds 模型信息读取失败。${error.message}`); }
      }
      if (signal.aborted) return hold;
      if (directProvider && !native) window.providers[directProvider].requests = mark.requests;
      return { ...body, [MARKER]: mark };
    });
    return await withinBudget(work, signal, hold);
  } catch (error) {
    console.warn(`one hundred rounds 无法准备保护状态。${error.message}`);
    return directProvider ? paused(body, `one hundred rounds 无法准备保护状态。${error.message}`) : undefined;
  }
}

export async function onResponse(reply, ctx) {
  const request = ctx.request || {};
  const mark = markerFrom(request);
  const report = reply?.usage?.[MARKER];
  if (!mark?.key || mark.hold || mark.native) return;
  const options = optionsOf(ctx.options);
  if (!options.enabled || (!mark.directProvider && !options.providers.includes(report?.provider))) return;
  await store.update(mark.key, window => {
    window.failed = ctx.success === false;
    if (!report?.provider || !options.providers.includes(report.provider)) return;
    const state = window.providers[report.provider] ||= { requests: 0 };
    if (mark.directProvider) return;
    const original = itemsOf(request, ctx.protocol);
    const patch = mark.patches[report.provider];
    if (!patch || (patch.previousSession !== state.upstreamSession && patch.session !== state.upstreamSession)) return;
    if (mark.sequence < state.lastSequence) {
      if (patch.session === state.upstreamSession) state.requests++;
      return;
    }
    state.lastSequence = mark.sequence;
    // matchingState assigned a fresh session when this request's history changed.
    if (patch.session !== state.upstreamSession) {
      delete state.compact;
      if (patch.fold) state.compact = patch.fold;
      state.requests = 0;
      state.upstreamSession = patch.session;
    }
    state.model = report.model;
    state.requests = Math.max(state.requests + 1, report.requests);
    const model = options.backupModel;
    clearFailure(state, model, original);
    const jobKey = `${mark.key}/${report.provider}`;
    const current = groupSummaries.get(jobKey);
    if (current) {
      if (current.model === model && matchesSummary(original, current.source)) return;
      groupSummaries.delete(jobKey);
      current.controller.abort();
    }
    if (!model || ctx.success === false || state.requests < options.fallbackAt - 1 || (state.failures || 0) >= 2) return;
    const source = summaryPrefix(original, patch.items || original, ctx.protocol);
    const job = { model, source, controller: new AbortController() };
    groupSummaries.set(jobKey, job);
    const signal = AbortSignal.any([job.controller.signal, AbortSignal.timeout(180000)]);
    const finish = (summary, error) => store.update(mark.key, latest => {
      if (groupSummaries.get(jobKey) !== job) return;
      groupSummaries.delete(jobKey);
      if (latest.providers[report.provider] !== state) return;
      if (error) {
        recordFailure(state, error.message, source);
        console.warn(`one hundred rounds 路由组摘要失败。${error.message}`);
      } else acceptSummary(state, summary, original, ctx.protocol);
    });
    summarize(request, ctx.protocol, state.compact, model, signal)
      .then(summary => finish(summary), error => finish(undefined, error))
      .catch(error => console.warn(`one hundred rounds 状态保存失败。${error.message}`));
  });
}
