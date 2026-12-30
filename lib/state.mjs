import { createHash } from 'node:crypto';
import { readFile, mkdir, writeFile, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const MAX_WINDOWS = 512;

export function configDirectory() {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'magpie');
}

// The digest lets a saved summary match its original prefix without retaining it.
export function digest(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
}

// Cache each committed entry as UTF-8, ready to write. A busy window should
// not re-encode every other conversation's summary on each request.
function encodeWindow(key, window) {
  return Buffer.from(JSON.stringify(key) + ':' + JSON.stringify(window));
}

async function readState(file) {
  let state;
  try { state = JSON.parse(await readFile(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return { windows: new Map() };
    // JSON parse errors can quote private summary text in the hook's error message.
    if (error instanceof SyntaxError) throw new Error('轮次状态文件无效');
    throw error;
  }
  if (!state?.windows || typeof state.windows !== 'object' || Array.isArray(state.windows)) {
    throw new Error('轮次状态文件无效');
  }
  // Recover the original recency order once. An incomplete entry cannot block other windows.
  const entries = Object.entries(state.windows).filter(([, window]) => window?.providers && typeof window.providers === 'object');
  entries.sort(([, a], [, b]) => a.seenAt - b.seenAt);
  state.windows = new Map(entries.map(([key, window]) => [key, encodeWindow(key, window)]));
  return state;
}

// On Windows a reader can hold the old file open for a moment during a swap.
export async function replaceFile(next, file) {
  for (let attempt = 0; ; attempt++) {
    try { return await rename(next, file); }
    catch (error) {
      if (process.platform !== 'win32' || attempt >= 3 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      await delay(20 * (attempt + 1));
    }
  }
}

async function writeState(file, { windows, ...metadata }) {
  const next = file + '.next';
  const fields = JSON.stringify(metadata).slice(1, -1);
  const chunks = [Buffer.from('{' + (fields && fields + ',') + '"windows":{')];
  const comma = Buffer.from(',');
  for (const entry of windows.values()) {
    if (chunks.length > 1) chunks.push(comma);
    chunks.push(entry);
  }
  chunks.push(Buffer.from('}}'));
  const data = Buffer.concat(chunks);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  try {
    await writeFile(next, data, { mode: 0o600 });
    await replaceFile(next, file);
  } catch (error) {
    await unlink(next).catch(() => {});
    throw error;
  }
}

export function createStore(file = join(configDirectory(), 'round-guard', 'state.json')) {
  let loaded;
  let writes = Promise.resolve();
  let scheduled;
  const pending = new Map();
  const locks = new Map();

  function save(state, key, window, migratedFrom) {
    // Detach any references returned by the action before sharing a commit with other windows.
    pending.set(key, { snapshot: encodeWindow(key, window), migratedFrom });
    if (scheduled) return scheduled;
    scheduled = writes.then(async () => {
      scheduled = undefined;
      const windows = new Map(state.windows);
      for (const [id, { snapshot, migratedFrom }] of pending) {
        if (migratedFrom) windows.delete(migratedFrom);
        windows.delete(id);
        windows.set(id, snapshot);
      }
      pending.clear();
      // Evict idle windows first so a slow action can still retry from its previous commit.
      for (const id of windows.keys()) {
        if (windows.size <= MAX_WINDOWS) break;
        if (!locks.has(id)) windows.delete(id);
      }
      while (windows.size > MAX_WINDOWS) windows.delete(windows.keys().next().value);
      await writeState(file, { ...state, windows });
      state.windows = windows;
    });
    writes = scheduled.catch(() => {});
    return scheduled;
  }

  return {
    async update(key, action, legacyKey) {
      const previous = locks.get(key) || Promise.resolve();
      const job = previous.catch(() => {}).then(async () => {
        loaded ??= readState(file).catch(error => {
          loaded = undefined;
          throw error;
        });
        const state = await loaded;
        const oldKey = !state.windows.has(key) && legacyKey?.();
        const id = oldKey || key;
        const saved = state.windows.get(id);
        const window = saved ? JSON.parse('{' + saved + '}')[id] : { requests: 0, providers: {}, seenAt: Date.now() };
        const result = await action(window);
        window.seenAt = Date.now();
        await save(state, key, window, oldKey);
        return result;
      });
      locks.set(key, job);
      try { return await job; } finally { if (locks.get(key) === job) locks.delete(key); }
    },
  };
}
