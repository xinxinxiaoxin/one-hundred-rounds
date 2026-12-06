import { watch } from 'node:fs';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { enabledCatalog } from './catalog.mjs';
import { configDirectory } from './state.mjs';

const directory = fileURLToPath(new URL('../ui/.round-guard-catalog/', import.meta.url));
const catalogFiles = new Set(['providers.json', 'settings.json', 'plugins.json', 'plugin-auth.json', 'plugin-providers.json', 'logins.json', 'quotas.json']);

export function watchCatalog(id, { folder = directory, config = configDirectory(), read = enabledCatalog } = {}) {
  if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) return;
  let timer, watcher;
  let busy = false;
  let dirty = false;
  let closed = false;
  let retryMs = 1000;
  function schedule(ms) {
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(publish, ms);
    timer.unref();
  }
  async function publish() {
    if (busy) { dirty = true; return; }
    busy = true;
    dirty = false;
    let data;
    try { data = await read(); }
    catch { data = { error: '无法读取当前喜鹊的启用目录。请检查网关后刷新。' }; }
    if (closed) return;
    const file = join(folder, `${id}.js`);
    const temp = `${file}.${randomUUID()}.tmp`;
    let success = false;
    try {
      await mkdir(folder, { recursive: true });
      const snapshot = JSON.stringify({ ...data, id, updatedAt: Date.now() });
      // The page loads same-folder scripts. Serialize catalog names as JSON data.
      await writeFile(temp, `document.currentScript.roundCatalog = ${snapshot};\n`, { mode: 0o600 });
      await rename(temp, file);
      success = !data.error;
    } catch (error) {
      console.warn(`one hundred rounds 目录写入失败。${error.code || error.name}`);
      await unlink(temp).catch(() => {});
    }
    busy = false;
    // Reconcile host-side account changes that do not produce a file event.
    schedule(dirty ? 0 : success ? 12000 : retryMs);
    retryMs = success ? 1000 : Math.min(retryMs * 2, 30000);
  }
  try {
    watcher = watch(config, { persistent: false }, (_event, name) => {
      if (!name || catalogFiles.has(name)) schedule(200);
    });
    watcher.on('error', () => watcher.close());
  } catch { /* Periodic refresh also handles unavailable file notifications. */ }
  publish();
  return { close() { closed = true; watcher?.close(); clearTimeout(timer); } };
}
