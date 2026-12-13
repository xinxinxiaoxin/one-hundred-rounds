import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { enabledCatalog } from '../lib/catalog.mjs';

test('the selectors filter fresh and cached chat models against the latest enabled accounts', async () => {
  const accounts = [
    { provider: 'active', providerName: 'Active', on: false },
    { provider: 'active', providerName: 'Active', on: true },
    { provider: 'disabled', providerName: 'Disabled', on: false },
    { provider: 'no-chat', providerName: 'Image provider', on: true },
  ];
  let listed = [
    { id: 'active/custom/model', display_name: 'Selected' },
    { id: 'active/custom/model', display_name: 'Selected' },
    { id: 'disabled/model' },
    { id: 'local/model' },
    { id: 'no-chat/image', kind: 'image' },
    { id: 'auto/routed', owned_by: 'active' },
    { id: 'group/routed', owned_by: 'active' },
  ];
  let etag = '"v1"';
  const modelRequests = [];
  const server = createServer((req, res) => {
    let data;
    if (req.url === '/v1/magpie/accounts') data = accounts;
    if (req.url === '/v1/models?kind=chat') {
      const previousTag = req.headers['if-none-match'];
      modelRequests.push(previousTag);
      res.setHeader('ETag', etag);
      if (previousTag === etag) return res.writeHead(304).end();
      data = req.headers['x-magpie-drawers'] ? listed : [{ id: 'model' }];
    }
    if (req.url === '/v1/magpie/accounts?models=full') data = [{ ...accounts[1], models: [{ id: 'active/unselected' }] }];
    res.writeHead(data ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify({ data }));
  });
  const previous = process.env.MAGPIE_ADDR;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  process.env.MAGPIE_ADDR = `127.0.0.1:${server.address().port}`;
  try {
    const cache = {};
    assert.deepEqual(await enabledCatalog(cache), {
      providers: [{ id: 'active', name: 'Active' }, { id: 'no-chat', name: 'Image provider' }, { id: 'local', name: 'local' }],
      models: [{ id: 'active/custom/model', name: 'Selected', provider: 'active' }, { id: 'local/model', name: 'local/model', provider: 'local' }],
    });

    accounts[1].on = false;
    accounts[2].on = true;
    assert.deepEqual(await enabledCatalog(cache), {
      providers: [{ id: 'disabled', name: 'Disabled' }, { id: 'no-chat', name: 'Image provider' }, { id: 'local', name: 'local' }],
      models: [{ id: 'disabled/model', name: 'disabled/model', provider: 'disabled' }, { id: 'local/model', name: 'local/model', provider: 'local' }],
    });

    etag = '"v2"';
    listed = [{ id: 'local/replacement', display_name: 'Replacement' }];
    const refreshed = {
      providers: [{ id: 'disabled', name: 'Disabled' }, { id: 'no-chat', name: 'Image provider' }, { id: 'local', name: 'local' }],
      models: [{ id: 'local/replacement', name: 'Replacement', provider: 'local' }],
    };
    const updated = await enabledCatalog(cache);
    assert.deepEqual(updated, refreshed);
    assert.equal(await enabledCatalog(cache), updated);
    assert.deepEqual(modelRequests, [undefined, '"v1"', '"v1"', '"v2"']);
  } finally {
    if (previous === undefined) delete process.env.MAGPIE_ADDR;
    else process.env.MAGPIE_ADDR = previous;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
