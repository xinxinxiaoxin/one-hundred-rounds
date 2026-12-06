// Magpie reads assets inside this plugin's page folder on behalf of its sandboxed frame.
async function pageAsset(path) {
  const channel = `round-guard-${crypto.getRandomValues(new Uint32Array(2)).join('-')}`;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => finish(reject, new Error('喜鹊未响应。')), 10000);
    function finish(done, value) {
      clearTimeout(timeout);
      removeEventListener('message', onMessage);
      done(value);
    }
    function onMessage(event) {
      const message = event.data;
      if (event.source !== parent || message?.magpie !== 1 || message.id !== channel) return;
      if (message.error) finish(reject, new Error(message.error));
      else finish(resolve, message.result);
    }
    addEventListener('message', onMessage);
    parent.postMessage({ magpie: 1, id: channel, method: 'asset', params: { url: new URL(path, location.href).href } }, '*');
  });
}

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

async function readCatalog(id) {
  if (!/^[a-f0-9]{32}$/.test(id || '')) return;
  const { data } = await pageAsset(`.round-guard-catalog/${id}.json?t=${Date.now()}`);
  const catalog = JSON.parse(new TextDecoder().decode(data));
  if (catalog.id !== id) return;
  return catalog;
}

async function requestCatalog() {
  let { catalogId } = await magpie.options.get();
  if (!/^[a-f0-9]{32}$/.test(catalogId || '')) {
    const id = [...crypto.getRandomValues(new Uint8Array(16))].map(byte => byte.toString(16).padStart(2, '0')).join('');
    const current = await updateOptions(options => ({ ...options, catalogId: /^[a-f0-9]{32}$/.test(options.catalogId || '') ? options.catalogId : id }));
    catalogId = current.catalogId;
  }
  // Opening the page entry also starts the host if it stopped since the last save.
  await pageAsset(`index.html?catalog=${Date.now()}`);
  const deadline = Date.now() + 15000;
  do {
    const catalog = await readCatalog(catalogId).catch(() => null);
    if (catalog?.error) throw new Error(catalog.error);
    if (catalog && Date.now() - catalog.updatedAt < 90000) return catalog;
    await catalogDelay(350);
  } while (Date.now() < deadline);
  throw new Error('暂未收到当前喜鹊的启用目录，请确认插件目录可写后刷新。');
}
