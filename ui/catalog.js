const catalogDelay = ms => new Promise(resolve => setTimeout(resolve, ms));
let lastOptionWrite = 0;
let optionWrites = Promise.resolve();

function updateOptions(merge) {
  const write = optionWrites.then(async () => {
    await catalogDelay(Math.max(0, lastOptionWrite + 1050 - Date.now()));
    const current = await magpie.options.get();
    const updated = await magpie.options.set(merge(current));
    lastOptionWrite = Date.now();
    return updated;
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
    return false;
  }
  const id = [...crypto.getRandomValues(new Uint8Array(16))].map(byte => byte.toString(16).padStart(2, '0')).join('');
  await updateOptions(options => ({ ...options, catalogId: validCatalogId(options.catalogId) ? options.catalogId : id }));
  location.reload();
  return true;
}

async function requestCatalog(confirmCurrent = false) {
  const requestedAt = Date.now();
  const deadline = requestedAt + 30000;
  let delay = 80;
  let problem;
  do {
    const catalog = await readCatalog(catalogId);
    const age = Date.now() - catalog?.updatedAt;
    if (catalog?.id === catalogId && age >= 0 && age <= 15000) {
      const verified = catalog.startedAt >= requestedAt && catalog.startedAt <= catalog.updatedAt;
      if (catalog.error) {
        problem = catalog.error;
        if (verified) throw new Error(problem);
      } else if (catalog.revision && Array.isArray(catalog.providers) && (!confirmCurrent || verified)) {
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
