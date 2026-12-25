// The real server over MCP: who gets to see the paid tools.
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const PAID = ['find_local_businesses', 'company_profile', 'find_company_people', 'verify_work_email'];
let child, port;

before(async () => {
  port = await new Promise((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => resolve(p)); });
  });
  child = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], {
    env: {
      PATH: process.env.PATH, PORT: String(port), BRIDGE_KEY: 'k', N8N_SHARED_SECRET: 's', N8N_WEBHOOK_LEADS_QUALIFIER: 'http://127.0.0.1:1/',
      TAPINALL_TOKEN: 'tap_test', PROSPECT_TENANT_IDS: 'inside',
    },
  });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => String(d).includes('listening') && resolve());
    child.on('exit', () => reject(new Error('server stopped')));
  });
});
after(() => child?.kill());

async function connect(tenantId) {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${port}/mcp/leads-qualifier?tenant_id=${tenantId}`), { requestInit: { headers: { 'x-bridge-key': 'k' } } },
  ));
  return client;
}
const names = async (client) => (await client.listTools()).tools.map((t) => t.name);

test('a listed tenant sees the paid tools; another tenant can neither see nor call them', async () => {
  const inside = await connect('inside');
  const customer = await connect('customer');
  assert.deepEqual((await names(inside)).filter((n) => PAID.includes(n)), PAID);
  const seen = await names(customer);
  assert.ok(seen.includes('list_leads'));
  assert.deepEqual(seen.filter((n) => PAID.includes(n)), []);

  const call = { name: 'company_profile', arguments: { website: 'x.co.id' } };
  const refused = await customer.callTool(call).catch((e) => ({ isError: true, content: [{ text: String(e) }] }));
  assert.equal(refused.isError, true);
  // No database in this test, so the listed tenant reaches the budget check and stops there.
  assert.match((await inside.callTool(call)).content[0].text, /budget check failed/);
  await inside.close();
  await customer.close();
});
