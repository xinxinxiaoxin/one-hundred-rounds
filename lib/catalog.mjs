import { gatewayURL } from './compact.mjs';
import { INTERNAL_AGENT } from './policy.js';

export async function enabledCatalog(cache = {}) {
  const base = await gatewayURL();
  const headers = { authorization: `Bearer magpie-${INTERNAL_AGENT}` };
  const signal = AbortSignal.timeout(12000);
  async function read(path, requestHeaders, previous) {
    const url = `${base}${path}`;
    if (previous?.url === url && previous.etag) requestHeaders['If-None-Match'] = previous.etag;
    const response = await fetch(url, { headers: requestHeaders, signal });
    if (response.status === 304 && requestHeaders['If-None-Match']) return previous.data;
    if (!response.ok) throw new Error(`喜鹊目录返回 ${response.status}`);
    const { data } = await response.json();
    if (!Array.isArray(data)) throw new Error('喜鹊目录格式无效');
    if (previous) Object.assign(previous, { url, etag: response.headers.get('etag'), data });
    return data;
  }

  const [accounts, listed] = await Promise.all([
    read('/v1/magpie/accounts', headers),
    // A Magpie catalog reader receives qualified IDs even in bare-ID-only mode.
    read('/v1/models?kind=chat', { ...headers, 'X-Magpie-Drawers': '1' }, cache),
  ]);
  // A 304 covers models only. Reuse the filtered list only if account switches
  // and display names still match the last successful pair of responses.
  const switches = JSON.stringify(accounts.map(({ provider, providerName, on }) => [provider, providerName, on]));
  if (cache.filtered?.listed === listed && cache.filtered.switches === switches) return cache.filtered.catalog;

  const providers = new Map();
  const accountProviders = new Set();
  for (const account of accounts) {
    accountProviders.add(account.provider);
    if (account.on) providers.set(account.provider, { id: account.provider, name: account.providerName || account.provider });
  }
  const models = new Map();
  for (const model of listed) {
    if (typeof model.id !== 'string' || !model.id.includes('/') || (model.kind && model.kind !== 'chat')) continue;
    const provider = model.id.split('/', 1)[0];
    if (provider === 'auto' || provider === 'group') continue;
    // Local keyless providers have a published model but no account row.
    if (!accountProviders.has(provider)) providers.set(provider, { id: provider, name: provider });
    if (providers.has(provider)) models.set(model.id, { id: model.id, name: model.display_name || model.id, provider });
  }
  const catalog = { providers: [...providers.values()], models: [...models.values()] };
  cache.filtered = { listed, switches, catalog };
  return catalog;
}
