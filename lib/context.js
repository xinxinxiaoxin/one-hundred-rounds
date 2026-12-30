import { applySummary, contextExcerpts, localCut } from './history.js';

export function estimateText(text) {
  const ascii = text.replace(/[^\x00-\x7f]/g, '').length;
  return Math.ceil(ascii / 3 + (text.length - ascii) * 1.25);
}

export function contextTokens(body, items, countText = estimateText) {
  function count(value) {
    if (typeof value === 'string') return countText(value);
    if (!value || typeof value !== 'object') return 0;
    if (Array.isArray(value)) {
      let tokens = 0;
      for (const part of value) tokens += count(part);
      return tokens;
    }
    if (['image', 'image_url', 'input_image', 'computer_screenshot', 'image_generation_call'].includes(value.type)) {
      return (value.detail || value.image_url?.detail) === 'low' ? 85 : 1536;
    }
    let tokens = 4;
    for (const key of Object.keys(value)) {
      const part = value[key];
      if (key === 'encrypted_content' && typeof part === 'string') tokens += Math.ceil(part.length / 4);
      else tokens += count(part);
    }
    return tokens;
  }
  let total = count(body.instructions) + count(body.system) + count(items);
  for (const schema of [body.tools, body.functions, body.response_format, body.text?.format]) {
    if (schema) total += countText(JSON.stringify(schema));
  }
  return total;
}

export function planContextFold(body, items, policy, previous, countText = estimateText, forced = false) {
  const limit = policy.localContextK * 1000;
  if (!limit || !policy.pluginFolding) return;
  const measure = (compact, ranges) => contextTokens(body, compact ? applySummary(items, compact, ranges) : items, countText);
  const before = measure(previous);
  if (!forced && before < limit) return;
  const incremental = body.previous_response_id && !items.some(item => item.role === 'assistant' || /_call$/.test(item.type || ''));
  const cut = incremental ? 0 : localCut(items, policy.fallbackAt);
  const plan = { local: true, handoff: true, cut, triggeredAt: Date.now() };
  const target = Math.floor(Math.min(limit, before) * 0.9);
  const ranges = [];
  let after = measure(plan, ranges);
  if (after > target && !incremental) {
    const recent = localCut(items, 3);
    if (recent > cut) {
      const shorter = { ...plan, cut: recent };
      const moreRanges = [];
      const reduced = measure(shorter, moreRanges);
      if (reduced < after) {
        plan.cut = recent;
        after = reduced;
        ranges.splice(0, ranges.length, ...moreRanges);
      }
    }
  }
  if (after > target) {
    plan.through = items.length;
    plan.textLimit = Math.max(256, Math.min(65536, Math.floor(target / 2)));
    for (;;) {
      plan.excerpts = contextExcerpts(items, plan.textLimit);
      ranges.length = 0;
      after = measure(plan, ranges);
      if (after <= target || plan.textLimit <= 256) break;
      plan.textLimit = Math.max(256, Math.floor(plan.textLimit / 2));
    }
  }
  if (after > target && plan.cut) {
    let fixed = measure({ ...plan, recordLimit: 1 });
    if (fixed >= limit) {
      const recent = localCut(items, 3);
      if (recent > plan.cut) {
        plan.cut = recent;
        fixed = measure({ ...plan, recordLimit: 1 });
      }
    }
    const available = Math.min(before, limit) - fixed;
    plan.recordLimit = Math.max(32, Math.floor(available / 2));
    ranges.length = 0;
    after = measure(plan, ranges);
  }
  if (after >= before) return;
  if (ranges.length) plan.toolExcerpts = ranges;
  return plan;
}
