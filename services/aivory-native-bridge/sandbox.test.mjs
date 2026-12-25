// The real server over MCP, with a stand-in for the avry-sandbox service.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

let child, sandbox, port, seen, answer;
const listen = (server) => new Promise((resolve) => { server.listen(0, '127.0.0.1', () => resolve(server.address().port)); });

before(async () => {
  sandbox = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      seen = { path: req.url, auth: req.headers.authorization, body: JSON.parse(body) };
      res.statusCode = answer.status;
      res.end(answer.body);
    });
  });
  const sandboxPort = await listen(sandbox);
  const free = http.createServer();
  port = await listen(free);
  await new Promise((resolve) => { free.close(resolve); });
  child = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], {
    env: {
      PATH: process.env.PATH, PORT: String(port), BRIDGE_KEY: 'k', N8N_SHARED_SECRET: 's',
      AVRY_SANDBOX_URL: `http://127.0.0.1:${sandboxPort}/`, SANDBOX_API_KEY: 'sandbox-key',
    },
  });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => String(d).includes('listening') && resolve());
    child.on('exit', () => reject(new Error('server stopped')));
  });
});
after(() => { child?.kill(); sandbox?.close(); });

const url = (query) => `http://127.0.0.1:${port}/mcp/sandbox${query}`;
async function withClient(run) {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url('?tenant_id=t1')), { requestInit: { headers: { 'x-bridge-key': 'k' } } }));
  try { return await run(client); } finally { await client.close(); }
}

test('lists the four sandbox tools', async () => {
  const names = await withClient(async (c) => (await c.listTools()).tools.map((t) => t.name));
  assert.deepEqual(names, ['sandbox_render_document', 'sandbox_render_sheet', 'sandbox_extract_pdf', 'sandbox_exec']);
});

test('forwards the call and returns links the dashboard can open', async () => {
  answer = { status: 200, body: JSON.stringify({ artifact_id: 'a1', thumbnail_id: 'b2' }) };
  const out = await withClient((c) => c.callTool({ name: 'sandbox_render_document', arguments: { mode: 'typst', markup: '= Hi' } }));
  assert.deepEqual(seen, { path: '/render/document', auth: 'Bearer sandbox-key', body: { mode: 'typst', markup: '= Hi' } });
  const data = JSON.parse(out.content[0].text);
  assert.equal(data.artifact_url, '/api/v1/sandbox/artifacts/a1');
  assert.equal(data.thumbnail_url, '/api/v1/sandbox/thumbnails/b2');
});

test('a sandbox error reaches the agent as an error', async () => {
  answer = { status: 400, body: JSON.stringify({ error: 'markup is required' }) };
  const out = await withClient((c) => c.callTool({ name: 'sandbox_render_document', arguments: { mode: 'typst' } }));
  assert.equal(out.isError, true);
  assert.match(out.content[0].text, /markup is required/);
});

test('needs the bridge key and a tenant', async () => {
  const status = async (query, headers) => (await fetch(url(query), { method: 'POST', headers, body: '{}' })).status;
  assert.equal(await status('?tenant_id=t1', {}), 401);
  assert.equal(await status('', { 'x-bridge-key': 'k' }), 400);
});
