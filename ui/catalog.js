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
  const deadline = Date.now() + (confirmCurrent ? 30000 : 15000);
  let firstRevision;
  do {
    const catalog = await readCatalog(catalogId);
    if (catalog?.error) throw new Error(catalog.error);
    if (catalog?.id === catalogId) {
      if (!confirmCurrent || (firstRevision !== undefined && firstRevision !== catalog.updatedAt)) return catalog;
      firstRevision = catalog.updatedAt;
    }
    await catalogDelay(350);
  } while (Date.now() < deadline);
  throw new Error('请重新打开插件页面，并确认网关运行、插件目录可写。');
}
