import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { enabledCatalog } from '../lib/catalog.mjs';

test('the selectors show enabled providers and only their published chat models', async () => {
  const accounts = [
    { provider: 'active', providerName: 'Active', on: false },
    { provider: 'active', providerName: 'Active', on: true },
    { provider: 'disabled', providerName: 'Disabled', on: false },
    { provider: 'no-chat', providerName: 'Image provider', on: true },
  ];
  const listed = [
    { id: 'active/custom/model', display_name: 'Selected' },
    { id: 'active/custom/model', display_name: 'Selected' },
    { id: 'disabled/model' },
    { id: 'local/model' },
    { id: 'no-chat/image', kind: 'image' },
    { id: 'auto/routed', owned_by: 'active' },
    { id: 'group/routed', owned_by: 'active' },
  ];
  const server = createServer((req, res) => {
    let data;
    if (req.url === '/v1/magpie/accounts') data = accounts;
    if (req.url === '/v1/models?kind=chat') data = req.headers['x-magpie-drawers'] ? listed : [{ id: 'model' }];
    if (req.url === '/v1/magpie/accounts?models=full') data = [{ ...accounts[1], models: [{ id: 'active/unselected' }] }];
    res.writeHead(data ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify({ data }));
  });
  const previous = process.env.MAGPIE_ADDR;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  process.env.MAGPIE_ADDR = `127.0.0.1:${server.address().port}`;
  try {
    assert.deepEqual(await enabledCatalog(), {
      providers: [{ id: 'active', name: 'Active' }, { id: 'no-chat', name: 'Image provider' }, { id: 'local', name: 'local' }],
      models: [{ id: 'active/custom/model', name: 'Selected', provider: 'active' }, { id: 'local/model', name: 'local/model', provider: 'local' }],
    });
  } finally {
    if (previous === undefined) delete process.env.MAGPIE_ADDR;
    else process.env.MAGPIE_ADDR = previous;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
