import { createHash } from 'node:crypto';
import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';

export function configDirectory() {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'magpie');
}

// The digest lets a saved summary match its original prefix without retaining it.
export function digest(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
}

export function createStore(file = join(configDirectory(), 'round-guard', 'state.json')) {
  let loaded;
  let writes = Promise.resolve();
  const locks = new Map();
  async function load() {
    loaded ??= readFile(file, 'utf8').then(JSON.parse).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return { windows: {} };
    });
    const state = await loaded;
    if (!state || typeof state.windows !== 'object' || !state.windows) throw new Error('轮次状态文件无效');
    return state;
  }
  async function save(state) {
    const keys = Object.keys(state.windows).sort((left, right) => state.windows[right].seenAt - state.windows[left].seenAt);
    for (const key of keys.slice(512)) {
      if (!locks.has(key)) delete state.windows[key];
    }
    const data = JSON.stringify(state);
    const job = writes.then(async () => {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(`${file}.next`, data, { mode: 0o600 });
      await rename(`${file}.next`, file);
    });
    writes = job.catch(() => {});
    await job;
  }
  return {
    async update(key, action) {
      const previous = locks.get(key) || Promise.resolve();
      const job = previous.catch(() => {}).then(async () => {
        const state = await load();
        const window = state.windows[key] ||= { requests: 0, providers: {}, seenAt: Date.now() };
        const result = await action(window);
        window.seenAt = Date.now();
        await save(state);
        return result;
      });
      locks.set(key, job);
      try { return await job; } finally { if (locks.get(key) === job) locks.delete(key); }
    },
  };
}
