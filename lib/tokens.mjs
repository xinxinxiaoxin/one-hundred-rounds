import { loadCounter } from './o200k.mjs';
import { contextTokens, estimateText, planContextFold } from './context.js';
import { localFold } from './compact.mjs';
import { digest } from './state.mjs';

const counts = new Map();
let countTokens;

export function countText(text) {
  if (!countTokens) {
    try { countTokens = loadCounter(); }
    catch { countTokens = estimateText; }
  }
  if (text.length < 128) return countTokens(text);
  const key = digest(text);
  if (counts.has(key)) return counts.get(key);
  let total = 0;
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(text.length, offset + 8192);
    if (end < text.length && text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff) end--;
    total += countTokens(text.slice(offset, end));
    offset = end;
  }
  if (counts.size >= 2048) counts.delete(counts.keys().next().value);
  counts.set(key, total);
  return total;
}

// A byte can contribute at most one ordinary BPE token. Keep the dictionary
// unloaded for inputs that cannot reach the threshold even at this bound.
export function byteBound(history, visible = history.items) {
  if (visible === history.items && history.byteBound !== undefined) return history.byteBound;
  const size = contextTokens(history.body, visible, text => Buffer.byteLength(text));
  if (visible === history.items) history.byteBound = size;
  return size;
}

export function contextFold(history, policy, previous, forced) {
  if (!policy.pluginFolding || !policy.localContextK) return;
  const { body, items, protocol } = history;
  if (!previous && !forced && byteBound(history) < policy.localContextK * 1000) return;
  const key = ['context', previous?.prefix, previous?.cut, previous?.textLimit, previous?.recordLimit, previous?.text, forced].join('/');
  if (!history.folds.has(key)) {
    const plan = planContextFold(body, items, policy, previous, countText, forced);
    if (plan) plan.trigger = 'context-' + policy.localContextK + 'k';
    history.folds.set(key, plan && localFold(items, protocol, policy.fallbackAt, plan));
  }
  return history.folds.get(key);
}
