import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { configDirectory } from './state.mjs';
import { isRoundLimit, MARKER } from './policy.js';

const LEDGER_CLOCK_TOLERANCE_MS = 1;

// Magpie can deliver a failed hook with reply=null. Only inspect the end of
// the local ledger on failure. Never copy error messages into the state file.
async function recentUsage() {
  const file = await open(join(configDirectory(), 'usage.jsonl'), 'r');
  try {
    const { size } = await file.stat();
    const length = Math.min(size, 64 * 1024);
    const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, size - length);
    const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
    if (size > length) lines.shift();
    return lines;
  } finally { await file.close(); }
}

function sameRequestKind(row, ctx, mark) {
  if (row.kind === 'compact') return mark.native;
  // Bun calls both kinds of worker 'subagent'. The ledger records a Codex
  // spawn as a kind, and a Claude fork as a separate subagent field.
  if (row.subagent || row.kind === 'collab_spawn') return ctx.kind === 'subagent';
  return (row.kind || '') === (ctx.kind || '');
}

function recoveryFor(error, provider, mark) {
  if (isRoundLimit(error)) return { provider, trigger: 'provider-limit' };
  if (!mark.localProviders?.includes(provider)) return;
  const text = typeof error === 'string' ? error : error?.message || '';
  if (!mark.native) {
    const full = /context_length_exceeded|maximum context length|context (?:window|length) (?:limit )?exceeded|prompt is too long|上下文(?:长度|窗口)?.{0,12}(?:超过|超出|已满|过长|达到上限)/i;
    if (mark.localContextK && (error?.code === 'context_length_exceeded' || full.test(text))) return { provider, trigger: 'context-limit' };
    return;
  }
  const unsupported = /不支持(?:原生)?上下文压缩|context (?:compaction|compression) (?:is )?(?:not supported|unsupported)|(?:unsupported|does not support|doesn't support) context (?:compaction|compression)/i;
  if (unsupported.test(text)) return { provider, trigger: 'native-rejected' };
}

export async function detectRejection(reply, ctx, mark) {
  if (mark.native && mark.backupModel && !mark.backupModel.startsWith(mark.directProvider + '/')) return;
  if (reply?.error) {
    const provider = reply.usage?.[MARKER]?.provider || mark.directProvider;
    const recovery = provider && recoveryFor(reply.error, provider, mark);
    if (recovery) return recovery;
  }
  const dispatched = ctx.state?.dispatched;
  if (!dispatched || ctx.success !== false) return;
  const finished = Date.now();
  const lines = await recentUsage().catch(() => []);
  let failure;
  for (const line of lines) {
    if (!line) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const start = Date.parse(row?.t);
    if (!(start >= dispatched - LEDGER_CLOCK_TOLERANCE_MS && start <= finished) || !row.err) continue;
    if ((row.session || '') !== (ctx.session || '') || (row.agent || '') !== (ctx.agent || '')) continue;
    if (row.req !== ctx.request.model || typeof row.ep !== 'string' || row.ep.split(' ')[0] !== ctx.path) continue;
    if (!sameRequestKind(row, ctx, mark) || (row.request_type === 'stream') !== !!ctx.stream) continue;
    // There is no common request ID in the hook and usage APIs. Overlapping
    // failures with the same identity are ambiguous, even across providers.
    if (failure) return;
    failure = row;
  }
  if (failure) return recoveryFor(failure.err, failure.provider, mark);
}
