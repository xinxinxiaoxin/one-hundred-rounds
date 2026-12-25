import { access, open } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { recentUsage } from './limit.mjs';
import { configDirectory } from './state.mjs';

function validUA(value) {
  if (Array.isArray(value)) value = value[0];
  if (typeof value === 'string' && /^[\x20-\x7e]{1,1024}$/.test(value)) return value.trim();
}

function headerUA(headers) {
  if (typeof headers?.get === 'function') return validUA(headers.get('user-agent'));
  const key = Object.keys(headers || {}).find(name => name.toLowerCase() === 'user-agent');
  if (key) return validUA(headers[key]);
}

export function requestUA(ctx) {
  return validUA(ctx.userAgent) || headerUA(ctx.headers) || headerUA(ctx.requestHeaders);
}

async function readArchivedHeader(row) {
  const file = await open(join(configDirectory(), 'request-archive', row.archive + '.json'), 'r');
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(32768), 0, 32768, 0);
    const prefix = buffer.toString('utf8', 0, bytesRead);
    const boundary = /}\s*,\s*"body"\s*:/.exec(prefix);
    if (!boundary) return;
    const record = JSON.parse(prefix.slice(0, boundary.index + 1) + '}}');
    if (record.id === row.archive && record.call?.agent === row.agent) return headerUA(record.request?.headers);
  } finally { await file.close(); }
}

async function archivedAgents(agents, session) {
  const values = new Map();
  const remaining = new Set(agents);
  const lines = await recentUsage();
  for (const line of lines.reverse()) {
    if (!line.includes('"archive"')) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!remaining.has(row?.agent) || !['127.0.0.1', '::1'].includes(row.client_ip)) continue;
    if (session ? row.session !== session : row.status !== 200) continue;
    if (typeof row.archive !== 'string' || !/^\d{4}-\d{2}-\d{2}\/\d{6}-[a-f0-9]{16}$/.test(row.archive)) continue;
    const header = await readArchivedHeader(row).catch(() => undefined);
    if (!header) continue;
    values.set(row.agent, header);
    remaining.delete(row.agent);
    if (!remaining.size) break;
  }
  return Object.fromEntries(values);
}

export function recentClientAgents() {
  return archivedAgents(['codex', 'claude', 'antigravity']).catch(() => ({}));
}

export async function summaryUA(ctx) {
  const original = requestUA(ctx) || validUA(ctx.state?.userAgent);
  if (original) return original;
  const agent = ctx.caller?.agent || ctx.agent;
  if (typeof agent !== 'string' || !/^[a-z0-9._-]{1,100}$/i.test(agent)) return 'one-hundred-rounds';
  const configured = validUA(ctx.options?.summaryUserAgents?.[agent]);
  if (configured) return configured;
  if (ctx.origin !== 'local' || !ctx.session || ctx.caller?.via?.length) return agent;
  try {
    await access(join(configDirectory(), 'request-archive'));
    const archived = await archivedAgents([agent], ctx.session);
    if (Object.hasOwn(archived, agent)) return archived[agent];
    await delay(30);
    const retry = await archivedAgents([agent], ctx.session);
    return Object.hasOwn(retry, agent) ? retry[agent] : agent;
  } catch { return agent; }
}
