const catalogDelay = ms => new Promise(resolve => setTimeout(resolve, ms));
let lastOptionWrite = 0;
let optionWrites = Promise.resolve();

function updateOptions(merge) {
  const write = optionWrites.then(async () => {
    const remaining = lastOptionWrite + 1050 - Date.now();
    if (remaining > 0) await catalogDelay(remaining);
    for (let attempt = 0; attempt < 2; attempt++) {
      const current = await magpie.options.get();
      const next = await merge(current);
      if (!next) return;
      try {
        const updated = await magpie.options.set(next);
        lastOptionWrite = Date.now();
        return updated;
      } catch (error) {
        // Magpie's per-plugin write limit survives closing and reopening the frame.
        if (attempt || !error.message?.includes('a page sets its options once a second at most')) throw error;
        await catalogDelay(1050);
      }
    }
  });
  optionWrites = write.catch(() => {});
  return write;
}

function readCatalog(id) {
  return new Promise(resolve => {
    const script = document.createElement('script');
    const done = () => {
      clearTimeout(timeout);
      script.onload = script.onerror = null;
      script.remove();
      resolve(script.roundCatalog);
    };
    const timeout = setTimeout(done, 3000);
    script.onload = script.onerror = done;
    script.src = `.round-guard-catalog/${id}.js?t=${Date.now()}`;
    document.head.appendChild(script);
  });
}

const validCatalogId = id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id);
let catalogId;

async function initializeCatalog(saved) {
  if (validCatalogId(saved.catalogId)) {
    catalogId = saved.catalogId;
    return;
  }
  const id = [...crypto.getRandomValues(new Uint8Array(16))].map(byte => byte.toString(16).padStart(2, '0')).join('');
  const options = await updateOptions(current => ({ ...current, catalogId: validCatalogId(current.catalogId) ? current.catalogId : id }));
  catalogId = options.catalogId;
}

async function requestUserAgents() {
  const uaLookupAt = Date.now();
  await updateOptions(options => ({ ...options, uaLookupAt }));
  const deadline = uaLookupAt + 10000;
  do {
    const snapshot = await readCatalog(catalogId);
    if (snapshot?.id === catalogId && snapshot.uaLookupAt === uaLookupAt) return snapshot.userAgents;
    await catalogDelay(200);
  } while (Date.now() < deadline);
  throw new Error('读取超时，请重新打开插件页面再试。');
}

async function requestCatalog(confirmCurrent = false, saving = false) {
  const requestedAt = Date.now();
  const deadline = requestedAt + 8000;
  let delay = 40;
  let problem;
  do {
    const catalog = await readCatalog(catalogId);
    const age = Date.now() - catalog?.updatedAt;
    if (catalog?.id === catalogId && age >= 0 && age <= 15000) {
      const verified = catalog.startedAt >= requestedAt && catalog.startedAt <= catalog.updatedAt;
      // Re-read the file on save. The watcher removes it on configuration
      // changes. If the watcher is down, wait for a post-click gateway check.
      const watched = saving && catalog.watching && age <= 2200;
      if (catalog.error) {
        problem = catalog.error;
        if (verified) throw new Error(problem);
      } else if (catalog.revision && Array.isArray(catalog.providers) && (!confirmCurrent || verified || watched)) {
        return catalog;
      }
    }
    await catalogDelay(delay);
    delay = Math.min(confirmCurrent && !problem ? 300 : 800, delay * 2);
  } while (Date.now() < deadline);
  throw new Error(problem || '请重新打开插件页面，并确认网关运行、插件目录可写。');
}

const providerModels = new WeakMap();

function labelModels(models, provider) {
  const counts = new Map();
  const labeled = models.map(model => ({
    ...model,
    name: !model.name || model.name === model.id ? model.id.slice(provider.length + 1) : model.name,
  }));
  for (const model of labeled) {
    counts.set(model.name, (counts.get(model.name) || 0) + 1);
  }
  for (const model of labeled) {
    if (counts.get(model.name) > 1) model.name += ` · ${model.id.slice(provider.length + 1)}`;
  }
  return labeled;
}

async function requestModels(directory, provider) {
  const slot = directory.providers.findIndex(row => row.id === provider);
  const row = directory.providers[slot];
  if (!row?.modelCount) return [];
  if (!providerModels.has(row)) {
    const pending = readCatalog(`${directory.id}-${slot}`).then(result => {
      if (result?.id !== directory.id || result.provider !== provider || result.version !== row.version || !Array.isArray(result.models)) {
        providerModels.delete(row);
        throw new Error('模型列表已变化，请刷新列表。');
      }
      return labelModels(result.models, provider);
    });
    providerModels.set(row, pending);
  }
  return providerModels.get(row);
}
