// The daily budget against a real Postgres. Same rules as agents/data-analyst.pg.test.mjs:
// needs TEST_DATABASE_URL, and the database name must contain "test".
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';

import { verifyWorkEmail } from './prospect.mjs';

const url = process.env.TEST_DATABASE_URL;
const enabled = Boolean(url) && /test/i.test(new URL(url).pathname);
const opts = { skip: enabled ? false : 'set TEST_DATABASE_URL to a database whose name contains "test"' };
let pool;

before(async () => {
  if (!enabled) return;
  pool = new pg.Pool({ connectionString: url, max: 10 });
  await pool.query('CREATE SCHEMA IF NOT EXISTS aivory_ops; DROP TABLE IF EXISTS aivory_ops.prospect_spend');
  const migration = readFileSync(new URL('./migrations/2026-12-26-prospect-spend.sql', import.meta.url), 'utf8');
  await pool.query(migration);
  await pool.query(migration);
});
after(async () => { await pool?.end(); });

test('twenty calls at once never spend more than the cap', opts, async () => {
  Object.assign(process.env, { TAPINALL_TOKEN: 't', PROSPECT_TENANT_IDS: 'inside', PROSPECT_DAILY_CAP_USD: '0.00225' });
  let calls = 0;
  const run = (cost, status = 200) => verifyWorkEmail({ email: 'a@x.id' }, {
    tenantId: 'inside', log: () => {}, query: async (sql, params) => (await pool.query(sql, params)).rows,
    fetchImpl: async () => { calls++; return new Response('{"status":"verified"}', { status, headers: { 'x-tap-cost-micro': String(cost) } }); },
  });
  const spent = async () => Number((await pool.query('SELECT spent_micro FROM aivory_ops.prospect_spend')).rows[0].spent_micro);

  await run(0, 500);
  assert.equal(await spent(), 0);
  calls = 0;
  const out = await Promise.all(Array.from({ length: 20 }, () => run(450)));
  assert.equal(out.filter((o) => o.success).length, 5);
  assert.equal(calls, 5);
  assert.equal(await spent(), 2250);
  assert.equal((await run(450)).success, false);
});
