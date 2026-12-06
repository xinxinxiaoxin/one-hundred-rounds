import { MARKER, INTERNAL_AGENT, optionsOf, compacting, historyReplies, windowIdentity, itemsOf, markerFrom } from './lib/policy.js';
import { createStore, digest } from './lib/state.mjs';
import { modelCatalog, summarize, matchesSummary, applySummary } from './lib/compact.mjs';
import { createSummaryJobs } from './lib/summary-jobs.mjs';

const store = createStore();
const jobs = createSummaryJobs();
let cachedCatalog;
let catalogAt = 0;

async function catalog(signal) {
  if (!cachedCatalog || Date.now() - catalogAt > 60000) {
    cachedCatalog = await modelCatalog(signal);
    catalogAt = Date.now();
  }
  return cachedCatalog;
}

export async function onRequest(body, ctx) {
  const options = optionsOf(ctx.options);
  const agent = ctx.caller?.agent || ctx.agent;
  if (!options.enabled || !options.providers.length || agent === INTERNAL_AGENT || !['responses', 'anthropic'].includes(ctx.protocol)) return;
  const key = digest(windowIdentity(body, ctx));
  const signal = AbortSignal.any([ctx.signal || new AbortController().signal, AbortSignal.timeout(25000)]);
  return store.update(key, async window => {
    const directProvider = options.providers.find(id => body.model.startsWith(`${id}/`));
    const providers = directProvider ? [directProvider] : Object.keys(window.providers).filter(id => options.providers.includes(id));
    if (compacting(body, ctx)) {
      if (options.backupModel && providers.length && (window.failed || historyReplies(body, ctx.protocol) >= options.fallbackAt || providers.some(id => (window.providers[id]?.requests || window.requests) >= options.fallbackAt))) {
        body[MARKER] = { native: true, backupModel: options.backupModel };
        return body;
      }
      return undefined;
    }
    const original = itemsOf(body, ctx.protocol);
    window.requests = Math.max(window.requests, historyReplies(body, ctx.protocol)) + 1;
    const mark = { key, providers: options.providers, requests: window.requests, roundLimit: options.roundLimit, patches: {}, context: 0 };
    if (window.requests >= options.roundLimit) {
      try {
        const model = (await catalog(signal)).find(row => row.id === body.model);
        mark.context = model?.context_window || 0;
      } catch (error) { console.warn(`one hundred rounds：${error.message}`); }
    }
    for (const id of providers) {
      const state = window.providers[id] ||= { requests: window.requests - 1, model: body.model };
      if (state.compact && !matchesSummary(original, state.compact)) {
        delete state.compact;
        state.requests = historyReplies(body, ctx.protocol);
        delete state.failures;
      }
      const effective = state.compact ? applySummary(original, state.compact) : original;
      const effectiveBody = { ...body, [ctx.protocol === 'responses' ? 'input' : 'messages']: effective };
      state.requests = Math.max(state.requests, historyReplies(effectiveBody, ctx.protocol)) + 1;
      let compacted = false;
      let pending = false;
      if (state.requests >= options.fallbackAt) {
        try {
          const summaryModel = options.backupModel || state.model || body.model;
          if (state.summaryModel !== summaryModel || Date.now() - (state.errorAt || 0) > 60000) {
            delete state.failures;
            delete state.error;
          }
          state.summaryModel = summaryModel;
          if ((state.failures || 0) >= 2) throw new Error(state.error);
          const result = await jobs.wait(`${key}/${id}/${summaryModel}`, () => summarize(body, ctx.protocol, state.compact, summaryModel, AbortSignal.timeout(180000)), signal);
          pending = result.pending === true;
          if (result.error) { state.failures = (state.failures || 0) + 1; state.errorAt = Date.now(); throw new Error(result.error); }
          if (result.summary) {
            if (!matchesSummary(original, result.summary)) throw new Error('待压缩历史已改变，请重新发起压缩');
            state.compact = result.summary;
            state.requests = historyReplies({ ...body, [ctx.protocol === 'responses' ? 'input' : 'messages']: applySummary(original, result.summary) }, ctx.protocol) + 1;
            compacted = true;
            delete state.error;
            delete state.failures;
            console.log(`one hundred rounds：${ctx.kind || '会话'} ${id} 已生成摘要`);
          }
        } catch (error) {
          state.error = error.message;
          console.warn(`one hundred rounds：${id} ${error.message}`);
        }
      }
      mark.patches[id] = {
        requests: state.requests,
        compacted,
        items: state.compact ? applySummary(original, state.compact) : undefined,
        error: state.error,
        pending,
      };
    }
    if (directProvider) {
      const patch = mark.patches[directProvider];
      if (patch.pending || patch.error) mark.hold = { status: patch.pending || window.providers[directProvider].failures < 2 ? 503 : 400, message: patch.pending ? 'one hundred rounds 正在生成会话摘要，请稍后重试。' : `one hundred rounds 摘要失败：${patch.error}。请在插件页面检查备用摘要模型，或一分钟后重试。` };
    }
    body[MARKER] = mark;
    return body;
  });
}

export async function onResponse(reply, ctx) {
  const mark = markerFrom(ctx.request || {});
  const report = reply?.usage?.[MARKER];
  if (!mark?.key) return;
  await store.update(mark.key, window => {
    window.failed = ctx.success === false;
    if (!report?.provider) return;
    const state = window.providers[report.provider] ||= { requests: mark.requests };
    state.model = report.model;
  });
}
