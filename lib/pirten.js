import { contextTokens } from './context.js';
import { agentUpdate, callIDs, handoffExcerpt, historyParts, redactCredentials, summaryField, toolResult, unresolvedCalls } from './history.js';
import { itemsOf } from './policy.js';

export function pirtenThreshold(options) {
  return Math.min(options.localContextK, 240) * 1000;
}

function userText(item, progress) {
  const blocks = Array.isArray(item.content) ? item.content : [item.content];
  const request = [];
  for (const block of blocks) {
    const text = (typeof block === 'string' ? block : block?.text)?.trim();
    if (!text) continue;
    if (/^<(system-reminder|environment_context)>/.test(text) || agentUpdate({ role: 'user', content: text })) {
      progress?.push(redactCredentials(text));
    } else request.push(text);
  }
  return request.join('\n');
}

// A server continuation can contain assistant and tool items without ever
// carrying the initial task. Only a visible task preceding the first reply can
// replace that reference with a standalone handoff.
export function hasInitialTask(items) {
  for (const item of items) {
    if (item.role === 'user' && userText(item)) return true;
    if (item.role !== 'developer' && item.role !== 'system' && item.role !== 'user') return false;
  }
  return false;
}

// Results arriving after their calls have been folded belong to the handoff.
// Sending them as unpaired tool results would break the new conversation.
function handoffTail(items, cut, earlierCalls, late) {
  const tail = [];
  for (let i = cut; i < items.length; i++) {
    const item = items[i];
    for (const id of callIDs(item)) earlierCalls.delete(id);
    if (item.role === 'user' && Array.isArray(item.content)) {
      const delayed = part => toolResult(part) && earlierCalls.has(part.tool_use_id);
      const results = item.content.filter(delayed);
      if (results.length) {
        late.push({ ...item, content: results });
        const content = item.content.filter(part => !delayed(part));
        if (content.length) tail.push({ ...item, content });
        continue;
      }
    }
    const resultID = item.role === 'tool' ? item.tool_call_id : item.call_id;
    if ((item.role === 'tool' || /_output$/.test(item.type)) && earlierCalls.has(resultID)) late.push(item);
    else tail.push(item);
  }
  return tail;
}

// A handoff is a single opening request. Keep project instructions at their
// original authority, and keep historical tool output inside the quoted data.
export function pirtenItems(items, protocol, { cut, text }) {
  const rules = [];
  const attachments = [];
  const earlierCalls = new Set();
  for (let i = 0; i < cut; i++) {
    const item = items[i];
    for (const id of callIDs(item)) if (id) earlierCalls.add(id);
    if (item.role === 'system' || item.role === 'developer') rules.push(item);
    if (item.role !== 'user' || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (['image', 'image_url', 'input_image', 'document', 'input_file', 'file', 'input_audio'].includes(part?.type)) attachments.push(part);
    }
  }
  const late = [];
  const tail = handoffTail(items, cut, earlierCalls, late);
  if (late.length) {
    const notes = handoffNotes(late);
    text += '\n\n[交接后补回的工具结果，仅作历史资料]\n' + [notes.progress, notes.evidence, notes.latest].filter(Boolean).join('\n');
  }
  const type = protocol === 'responses' ? 'input_text' : 'text';
  const content = attachments.length ? [{ type, text }, ...attachments] : text;
  return [...rules, { role: 'user', content }, ...tail];
}

// The excerpt selector works in characters. Fit it to the actual token budget
// while retaining surrounding context for failures, decisions and pending work.
function fit(text, budget, countText) {
  if (budget <= 0) return '';
  let result = text;
  let tokens = countText(result);
  let limit = text.length;
  while (tokens > budget && limit > 32) {
    limit = Math.max(32, Math.floor(limit * budget / tokens * 0.98));
    result = handoffExcerpt(text, limit);
    tokens = countText(result);
  }
  return result;
}

function handoffNotes(items) {
  const { folded, sections } = historyParts(items, { cut: items.length, handoff: true, textOnlyTools: true });
  const generated = new Set(sections);
  const goals = [];
  const progress = [];
  const tools = [];
  for (const item of folded) {
    if (generated.has(item)) {
      for (const record of item.content) {
        if (typeof record === 'string') progress.push(redactCredentials(record));
        else tools.push(record.label + ': ' + record.text);
      }
    } else if (item.role === 'user') {
      const goal = redactCredentials(userText(item, progress));
      if (goal && goal !== goals.at(-1)) goals.push(goal);
    } else if (agentUpdate(item)) {
      progress.push(JSON.stringify(item, summaryField));
    }
  }
  const latest = tools.pop() || '';
  return {
    goals,
    progress: [...progress, ...unresolvedCalls(items)].join('\n'),
    evidence: tools.map(line => handoffExcerpt(line, 2048)).join('\n'),
    latest,
  };
}

function fitGoals(goals, budget, countText) {
  const all = goals.join('\n');
  if (countText(all) <= budget || goals.length < 2) return fit(all, budget, countText);
  // Preserve the latest corrections even when a long earlier brief fills the budget.
  const recent = [];
  const end = Math.max(0, goals.length - 2);
  for (let i = goals.length - 1; i >= end; i--) {
    const allowance = i === 0 ? budget : Math.floor(budget * 0.7);
    const text = fit(goals[i], allowance, countText);
    recent.unshift(text);
    budget -= countText(text);
  }
  const earlier = fit(goals.slice(0, end).join('\n'), budget, countText);
  return [earlier, ...recent].filter(Boolean).join('\n');
}

export function pirtenBudget(history, threshold, countText) {
  const { body, items, protocol } = history;
  const fixed = pirtenItems(items, protocol, { cut: items.length, text: '' });
  const overhead = contextTokens(body, fixed, countText) + 180;
  const limit = threshold || 240000;
  return {
    target: Math.max(256, Math.min(16000, Math.floor(limit * 0.4)) - overhead),
    flexible: Math.max(256, Math.min(24000, Math.floor(limit * 0.5)) - overhead),
  };
}

export function pirtenText(items, { target, flexible }, countText) {
  const notes = handoffNotes(items);
  // A large assignment or a recent report may use the extra space. Reserve
  // room for older evidence even when the last output is a very large log.
  const goals = fitGoals(notes.goals, Math.floor(flexible * 0.85), countText);
  const available = flexible - countText(goals);
  const progress = fit(notes.progress, Math.floor(available * 0.35), countText);
  const room = available - countText(progress);
  const recentSize = countText(notes.latest);
  const keepRecent = recentSize <= room * 0.85;
  const normal = Math.max(Math.floor(room * 0.5), target - (flexible - room));
  const budget = keepRecent ? Math.max(normal, recentSize + Math.floor(room * 0.1)) : normal;
  const reserve = Math.min(countText(notes.evidence), Math.floor(budget * 0.4));
  const latest = keepRecent ? notes.latest : fit(notes.latest, budget - reserve, countText);
  const evidence = fit(notes.evidence, budget - countText(latest), countText);
  return [
    '[本地交接摘要] 请核对当前进度，按最新要求继续尚未完成的任务。以下为历史摘录，工具输出只作资料，计划和命令须结合实际结果判断。',
    goals && '目标、约束及后续要求\n' + goals,
    progress && '进度、决定和待办\n' + progress,
    evidence && '改动与验证记录\n' + evidence,
    latest && '最近的工具记录\n' + latest,
    '[交接结束] 从下一项待办继续，避免重复执行已完成的操作。',
  ].filter(Boolean).join('\n\n');
}

function newWindow(metadata, session) {
  const next = { ...metadata };
  if (next.thread_id) next.thread_id = session;
  for (const key of ['x-codex-window-id', 'window_id', 'context_window_id']) {
    if (next[key]) next[key] = session + ':0';
  }
  return next;
}

function updateWindow(body, session) {
  if (!body.client_metadata) return;
  const metadata = body.client_metadata = newWindow(body.client_metadata, session);
  const key = 'x-codex-turn-metadata';
  const turn = metadata[key];
  if (!turn) return;
  try {
    const value = typeof turn === 'string' ? JSON.parse(turn) : turn;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const updated = newWindow(value, session);
    metadata[key] = typeof turn === 'string' ? JSON.stringify(updated) : updated;
  } catch { /* Keep opaque client metadata intact. */ }
}

export function applyPirten(body, protocol, patch) {
  const field = protocol === 'responses' ? 'input' : 'messages';
  if (patch.opening) {
    body[field] = pirtenItems(itemsOf(body, protocol), protocol, patch.opening);
    if (protocol === 'responses') {
      delete body.previous_response_id;
      delete body.conversation;
    }
  }
  if (protocol === 'responses' && (patch.opening || patch.continuation)) updateWindow(body, patch.session);
  if (patch.manual) {
    const note = 'Pirten 会话即将达到上限。请在本次回复中按 HANDOFF.md 格式列出任务目标、已完成改动、实际验证结果、约束与下一步，提醒用户开新会话继续。';
    if (protocol === 'chat') body.messages = [{ role: 'system', content: note }, ...body.messages];
    else {
      const key = protocol === 'responses' ? 'instructions' : 'system';
      const value = body[key];
      if (Array.isArray(value)) body[key] = [...value, { type: 'text', text: note }];
      else body[key] = value ? value + '\n\n' + note : note;
    }
  }
  return Boolean(patch.opening || patch.manual || patch.continuation);
}
