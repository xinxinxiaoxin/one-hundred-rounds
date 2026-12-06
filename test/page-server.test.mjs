import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startPageServer, localModels } from '../lib/page-server.mjs';

process.env.XDG_CONFIG_HOME = await mkdtemp(join(tmpdir(), 'round-guard-page-'));

const catalog = [
  { provider: 'selected', on: true, models: [
    { id: 'selected/gpt', display_name: 'GPT' },
    { id: 'selected/claude', display_name: 'Claude' },
    { id: 'selected/image', kind: 'image' },
  ] },
  { provider: 'backup', on: true, models: [
    { id: 'backup/summary', display_name: 'Summary model' },
    { id: 'backup/summary', display_name: 'Summary model' },
  ] },
  { provider: 'disabled', on: false, models: [{ id: 'disabled/model' }] },
  { provider: 'malformed', on: true, models: [{ id: 'model-without-provider' }] },
];

test('local model picker reads unique requestable models from Magpie accounts', async () => {
  const previous = process.env.MAGPIE_ADDR;
  const requested = [];
  const upstream = createServer((request, response) => {
    requested.push({ url: request.url, authorization: request.headers.authorization });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ data: request.url === '/v1/models' ? [{ id: 'selected/gpt', display_name: 'GPT' }] : catalog }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  process.env.MAGPIE_ADDR = `127.0.0.1:${upstream.address().port}`;
  try {
    const models = await localModels();
    assert.deepEqual(models.map(model => model.id), [
      'backup/summary', 'selected/claude', 'selected/gpt',
    ]);
    assert.equal(models.find(model => model.id === 'backup/summary').name, 'Summary model');
    assert.deepEqual(requested.map(row => row.url).sort(), ['/v1/magpie/accounts?models=full', '/v1/models']);
    assert.ok(requested.every(row => row.authorization === 'Bearer magpie-roundguard-summary'));
    assert.equal(JSON.stringify(models).includes('key'), false);
  } finally {
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    if (previous === undefined) delete process.env.MAGPIE_ADDR;
    else process.env.MAGPIE_ADDR = previous;
  }
});

test('the gateway catalog covers configured models when accounts contain no model metadata', async () => {
  const previous = process.env.MAGPIE_ADDR;
  const upstream = createServer((request, response) => {
    const data = request.url === '/v1/models'
      ? [{ id: 'selected/configured' }, { id: 'auto/best' }, { id: 'group/best' }]
      : [{ provider: 'selected', on: true }];
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  process.env.MAGPIE_ADDR = `127.0.0.1:${upstream.address().port}`;
  try {
    assert.deepEqual(await localModels(), [{ id: 'selected/configured', name: 'selected/configured', provider: 'selected' }]);
  } finally {
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    if (previous === undefined) delete process.env.MAGPIE_ADDR;
    else process.env.MAGPIE_ADDR = previous;
  }
});

test('page service limits access to its same-host token-protected model endpoint', async () => {
  const free = createServer();
  free.listen(0, '127.0.0.1');
  await once(free, 'listening');
  const port = free.address().port;
  await new Promise(resolve => free.close(resolve));
  const server = await startPageServer({ pagePort: port });
  const address = server.address();
  const origin = `http://127.0.0.1:${address.port}`;
  try {
    const page = await fetch(`${origin}/`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /name="round-guard-token" content="[a-f0-9]{64}"/);

    const options = await fetch(`${origin}/api/models`, { method: 'OPTIONS', headers: { origin: 'null' } });
    assert.equal(options.status, 204);
    assert.equal(options.headers.get('access-control-allow-origin'), 'null');

    const unauthorized = await fetch(`${origin}/api/models`, { headers: { origin: 'null' } });
    assert.equal(unauthorized.status, 401);

    const forbidden = await fetch(`${origin}/api/models`, { headers: { origin: 'https://example.com' } });
    assert.equal(forbidden.status, 403);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('the replacement host starts its page service after the old host releases the port', async () => {
  const previous = createServer();
  previous.listen(0, '127.0.0.1');
  await once(previous, 'listening');
  const port = previous.address().port;
  try {
    const { default: plugin } = await import('../index.mjs');
    assert.deepEqual(await plugin.server({}, { pagePort: port }), {});
  } finally { await new Promise(resolve => previous.close(resolve)); }
  await delay(1200);
  const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /name="round-guard-token"/);
});
