import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile, mkdir, writeFile, link, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { configDirectory } from './state.mjs';
import { gatewayURL } from './compact.mjs';
import { INTERNAL_AGENT } from './policy.js';

export async function localModels() {
  const base = await gatewayURL();
  const headers = { authorization: `Bearer magpie-${INTERNAL_AGENT}` };
  const results = await Promise.allSettled(['/v1/models', '/v1/magpie/accounts?models=full'].map(async path => {
    const response = await fetch(`${base}${path}`, { headers, signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw new Error(`喜鹊模型目录返回 ${response.status}`);
    return (await response.json()).data || [];
  }));
  if (results.every(result => result.status === 'rejected')) throw results[0].reason;
  const models = new Map();
  const add = model => {
    if (typeof model?.id !== 'string' || !model.id.includes('/')) return;
    if (model.kind && model.kind !== 'chat') return;
    const provider = model.id.split('/')[0];
    if (provider === 'auto' || provider === 'group') return;
    models.set(model.id, { id: model.id, name: model.display_name || model.id, provider });
  };
  for (const model of results[0].value || []) add(model);
  for (const account of results[1].value || []) {
    if (account.on === false) continue;
    for (const model of account.models || []) add(model);
  }
  return [...models.values()].sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name));
}

async function pageToken() {
  const directory = join(configDirectory(), 'round-guard');
  const file = join(directory, 'page-token');
  await mkdir(directory, { recursive: true });
  const temporary = `${file}.${randomBytes(8).toString('hex')}`;
  await writeFile(temporary, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  try { await link(temporary, file); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  finally { await unlink(temporary); }
  const token = (await readFile(file, 'utf8')).trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('页面令牌无效，请重新启动插件。');
  return token;
}

export async function startPageServer(options = {}) {
  const configuredPort = Number(options.pagePort);
  const port = Number.isInteger(configuredPort) && configuredPort >= 1 && configuredPort <= 65535 ? configuredPort : 3496;
  const token = await pageToken();
  const files = new Map([
    ['/', ['index.html', 'text/html']],
    ['/app.js', ['app.js', 'text/javascript']],
    ['/style.css', ['style.css', 'text/css']],
    ['/host.js', ['host.js', 'text/javascript']],
  ]);
  const server = createServer(async (request, response) => {
    const own = `http://127.0.0.1:${server.address().port}`;
    if (![`127.0.0.1:${server.address().port}`, `localhost:${server.address().port}`].includes(request.headers.host)) {
      response.writeHead(403).end();
      return;
    }
    const origin = request.headers.origin;
    if (origin && !['null', own, own.replace('127.0.0.1', 'localhost')].includes(origin)) {
      response.writeHead(403).end();
      return;
    }
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    const pathname = new URL(request.url, own).pathname;
    try {
      if (pathname === '/api/models') {
        response.setHeader('Access-Control-Allow-Origin', origin || 'null');
        response.setHeader('Vary', 'Origin');
        response.setHeader('Access-Control-Allow-Headers', 'x-round-guard-token');
        response.setHeader('Access-Control-Allow-Methods', 'GET');
        if (request.method === 'OPTIONS') { response.writeHead(204).end(); return; }
        if (request.method !== 'GET') { response.writeHead(405).end(); return; }
        if (request.headers['x-round-guard-token'] !== token) { response.writeHead(401).end(); return; }
        const models = await localModels();
        response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ models }));
        return;
      }
      const file = files.get(pathname);
      if (!file || request.method !== 'GET') { response.writeHead(404).end(); return; }
      let content = await readFile(new URL(`../ui/${file[0]}`, import.meta.url), 'utf8');
      if (pathname === '/') {
        content = content.replace('src="_magpie/bridge.js"', 'src="host.js"')
          .replace('</head>', `<meta name="round-guard-token" content="${token}"></head>`);
      }
      response.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'self' ${own}; style-src 'self' ${own} 'unsafe-inline'; connect-src 'self' ${own}; base-uri 'none'; form-action 'none'`);
      response.writeHead(200, { 'Content-Type': `${file[1]}; charset=utf-8` }).end(content);
    } catch {
      response.writeHead(502, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: '本地模型读取失败，请确认喜鹊网关正在运行后重试。' }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  server.unref();
  return server;
}
