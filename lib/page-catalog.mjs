import { watch } from 'node:fs';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { enabledCatalog } from './catalog.mjs';
import { configDirectory, digest, replaceFile } from './state.mjs';
import { recentClientAgents } from './user-agent.mjs';

const directory = fileURLToPath(new URL('../ui/.round-guard-catalog/', import.meta.url));
const catalogFiles = new Set(['providers.json', 'settings.json', 'plugins.json', 'plugin-auth.json', 'plugin-providers.json', 'logins.json', 'quotas.json']);
const refreshMs = 2000;

async function writeSnapshot(file, value, cancelled) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    const script = `document.currentScript.roundCatalog = ${JSON.stringify(value)};\n`;
    await writeFile(temp, script, { mode: 0o600 });
    if (cancelled()) return await unlink(temp);
    await replaceFile(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

// Only the small provider index needs a fresh timestamp on each gateway check.
async function publishModels(data, id, folder, previous, cancelled) {
  const groups = new Map(data.providers.map(row => [row.id, []]));
  for (const model of data.models) groups.get(model.provider)?.push(model);
  const providers = await Promise.all(data.providers.map(async (row, slot) => {
    const models = groups.get(row.id);
    const version = digest(models);
    if (models.length && previous[slot]?.version !== version) {
      await writeSnapshot(join(folder, `${id}-${slot}.js`), { id, provider: row.id, version, models }, cancelled);
    }
    return { ...row, modelCount: models.length, version };
  }));
  return providers;
}

export function watchCatalog(id, { folder = directory, config = configDirectory(), read = enabledCatalog, uaLookupAt } = {}) {
  if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) return;
  const file = join(folder, `${id}.js`);
  const cache = {};
  let agentLookup;
  let published;
  let timer, watcher;
  let busy = false;
  let dirty = false;
  let closed = false;
  let retryMs = 1000;
  const cancelled = () => closed || dirty;
  function schedule(ms) {
    if (closed) return;
    if (busy) {
      dirty = true;
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(publish, ms);
    timer.unref();
  }
  async function publish() {
    if (closed) return;
    busy = true;
    dirty = false;
    const startedAt = Date.now();
    let data;
    try { data = await read(cache); }
    catch { data = { error: '无法读取当前喜鹊的启用目录。请检查网关后刷新。' }; }
    let success = false;
    try {
      if (cancelled()) return;
      if (!published) await mkdir(folder, { recursive: true });
      const snapshot = { id, startedAt, watching: Boolean(watcher) };
      if (Number.isSafeInteger(uaLookupAt) && startedAt >= uaLookupAt && startedAt - uaLookupAt < 12000) {
        agentLookup ??= recentClientAgents();
        snapshot.uaLookupAt = uaLookupAt;
        snapshot.userAgents = await agentLookup;
      }
      if (data.error) snapshot.error = data.error;
      else {
        if (data !== published?.data) {
          const providers = await publishModels(data, id, folder, published?.providers || [], cancelled);
          if (cancelled()) {
            published = undefined;
            return;
          }
          published = { data, providers, revision: digest(providers) };
        }
        snapshot.providers = published.providers;
        snapshot.revision = published.revision;
      }
      await writeSnapshot(file, { ...snapshot, updatedAt: Date.now() }, cancelled);
      success = !data.error;
    } catch (error) {
      published = undefined;
      console.warn(`one hundred rounds 目录写入失败。${error.code || error.name}`);
    } finally {
      busy = false;
      if (dirty) schedule(0);
      else {
        // Some host-side account changes do not produce file events.
        schedule(success ? refreshMs : retryMs);
        retryMs = success ? 1000 : Math.min(retryMs * 2, 30000);
      }
    }
  }
  function invalidate() {
    // Hide pre-change choices while Magpie reloads the affected configuration.
    if (!dirty && !closed) unlink(file).catch(() => {});
    schedule(100);
  }
  try {
    watcher = watch(config, { persistent: false }, (_event, name) => {
      if (!name || catalogFiles.has(name)) invalidate();
    });
    watcher.on('error', () => {
      watcher.close();
      watcher = undefined;
      invalidate();
    });
  } catch { /* Periodic refresh also handles unavailable file notifications. */ }
  publish();
  return { close() { closed = true; watcher?.close(); clearTimeout(timer); } };
}
