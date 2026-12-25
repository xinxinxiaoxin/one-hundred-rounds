import { createRequire } from 'node:module';
import { contextTokens, estimateText, planContextFold } from './context.js';
import { localFold } from './compact.mjs';
import { digest } from './state.mjs';

const require = createRequire(import.meta.url);
const counts = new Map();
const ordinaryText = { disallowedSpecial: new Set() };
let countTokens;

export function countText(text) {
  if (!countTokens) {
    try { countTokens = require('gpt-tokenizer/encoding/o200k_base').countTokens; }
    catch { countTokens = estimateText; }
  }
  if (text.length < 128) return countTokens(text, ordinaryText);
  const key = digest(text);
  if (counts.has(key)) return counts.get(key);
  let total = 0;
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(text.length, offset + 8192);
    if (end < text.length && text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff) end--;
    total += countTokens(text.slice(offset, end), ordinaryText);
    offset = end;
  }
  if (counts.size >= 2048) counts.delete(counts.keys().next().value);
  counts.set(key, total);
  return total;
}

export function contextFold(history, policy, previous, forced) {
  if (!policy.pluginFolding || !policy.localContextK) return;
  const { body, items, protocol } = history;
  if (!previous && !forced) {
    history.byteBound ??= contextTokens(body, items, text => Buffer.byteLength(text));
    if (history.byteBound < policy.localContextK * 1000) return;
  }
  const key = ['context', previous?.prefix, previous?.cut, previous?.textLimit, previous?.recordLimit, previous?.text, forced].join('/');
  if (!history.folds.has(key)) {
    const plan = planContextFold(body, items, policy, previous, countText, forced);
    if (plan) plan.trigger = 'context-' + policy.localContextK + 'k';
    history.folds.set(key, plan && localFold(items, protocol, policy.fallbackAt, plan));
  }
  return history.folds.get(key);
}
