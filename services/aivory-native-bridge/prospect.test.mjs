import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  companyProfile, dailyCapMicro, findCompanyPeople, findLocalBusinesses, prospectEnabled, toDomain, verifyWorkEmail,
} from './prospect.mjs';
import { tools } from './agents/leads-qualifier.mjs';

const TOKEN = 'tap_test.secret-value';
let spent, calls, logs, replies;

/** Same rule as the SQL: add the amount only while it stays within the cap. */
async function query(sql, [a, b]) {
  if (sql.startsWith('INSERT')) {
    if (spent + a > b) return [];
    spent += a;
    return [{ day: '2026-12-26' }];
  }
  spent = Math.max(0, spent + b);
  return [];
}
const reply = (body, { status = 200, cost } = {}) => () =>
  new Response(JSON.stringify(body), { status, headers: cost === undefined ? {} : { 'x-tap-cost-micro': String(cost) } });
const ctx = (extra = {}) => ({
  tenantId: 'inside', query, retryDelayMs: 0, log: (l) => logs.push(l),
  fetchImpl: async (url, init) => {
    calls.push({ tool: url.split('/call/')[1], args: JSON.parse(init.body), auth: init.headers.Authorization });
    return (replies.length > 1 ? replies.shift() : replies[0])();
  },
  ...extra,
});

beforeEach(() => {
  process.env.TAPINALL_TOKEN = TOKEN;
  process.env.PROSPECT_TENANT_IDS = 'inside, second';
  process.env.PROSPECT_DAILY_CAP_USD = '0.01';
  spent = 0; calls = []; logs = []; replies = [];
});

const person = (n, email) => ({ name: `Person ${n}`, title: 'Director', company: { domain: 'x.co.id' }, email, phone: '0812', insight: 'x' });

test('only listed tenants, and only with a token', async () => {
  assert.equal(prospectEnabled('inside'), true);
  assert.equal(prospectEnabled('second'), true);
  assert.equal(prospectEnabled('customer'), false);
  assert.equal(prospectEnabled(''), false);
  const out = await findLocalBusinesses({ query: 'a', location: 'b' }, ctx({ tenantId: 'customer' }));
  assert.equal(out.success, false);
  assert.equal(calls.length, 0);
  delete process.env.TAPINALL_TOKEN;
  assert.equal(prospectEnabled('inside'), false);
});

test('the paid tools are marked as limited and never take a tenant id; the others stay open', () => {
  const limited = tools.filter((t) => t.enabled);
  assert.deepEqual(limited.map((t) => t.name), ['find_local_businesses', 'company_profile', 'find_company_people', 'verify_work_email']);
  for (const t of limited) {
    assert.equal(t.enabled('customer'), false);
    assert.equal('tenant_id' in t.inputSchema, false);
  }
  assert.ok(tools.find((t) => t.name === 'list_leads' && !t.enabled));
  assert.equal(tools.find((t) => t.name === 'find_company_people').inputSchema.limit.safeParse(11).success, false);
});

test('the real cost replaces the reserved one', async () => {
  replies = [reply({ rows: [{ name: 'Klinik', phone: '+62 31', website: 'https://k.id', cid: '1' }] }, { cost: 500 })];
  const out = await findLocalBusinesses({ query: 'klinik gigi', location: 'Surabaya' }, ctx());
  assert.equal(out.count, 1);
  assert.equal(out.businesses[0].phone, '+62 31');
  assert.equal('cid' in out.businesses[0], false);
  assert.equal(spent, 500);
});

test('without a reported cost the full reservation counts', async () => {
  replies = [reply({ rows: [] })];
  await findLocalBusinesses({ query: 'a', location: 'b' }, ctx());
  assert.equal(spent, 700);
});

test('the daily budget stops further calls, also when they start together', async () => {
  replies = [reply({ data: [] }, { cost: 4750 })];
  const search = () => findCompanyPeople({ website: 'x.co.id', limit: 2 }, ctx());
  const out = await Promise.all([search(), search(), search()]);
  assert.deepEqual(out.map((o) => o.success), [true, true, false]);
  assert.match(out[2].error, /budget is used up/);
  assert.equal(calls.length, 2);
  assert.equal(spent, 9500);
});

test('a bad or zero cap means no calls', async () => {
  for (const v of ['0', '-1', 'abc']) {
    process.env.PROSPECT_DAILY_CAP_USD = v;
    assert.equal(dailyCapMicro(), 0);
    assert.equal((await verifyWorkEmail({ email: 'a@x.id' }, ctx())).success, false);
  }
  assert.equal(calls.length, 0);
});

test('no database, no call', async () => {
  const out = await verifyWorkEmail({ email: 'a@x.id' }, ctx({ query: async () => { throw new Error('down'); } }));
  assert.match(out.error, /Nothing was charged/);
  assert.equal(calls.length, 0);
});

test('failed calls are refunded; a timeout is not, because it may have been charged', async () => {
  replies = [reply({}, { status: 500 })];
  assert.equal((await companyProfile({ website: 'x.co.id' }, ctx())).success, false);
  assert.equal(spent, 0);
  replies = [() => { throw Object.assign(new Error(`boom ${TOKEN}`), { name: 'TimeoutError' }); }];
  const out = await companyProfile({ website: 'x.co.id' }, ctx());
  assert.match(out.error, /timed out/);
  assert.equal(spent, 1850);
});

test('a refused parallel call is retried once', async () => {
  replies = [reply({}, { status: 402 }), reply({ status: 'verified' }, { cost: 450 })];
  assert.equal((await verifyWorkEmail({ email: 'a@x.id' }, ctx())).usable, true);
  assert.equal(calls.length, 2);
  assert.equal(spent, 450);
  replies = [reply({}, { status: 402 })];
  assert.match((await verifyWorkEmail({ email: 'a@x.id' }, ctx())).error, /balance may be empty/);
  assert.equal(calls.length, 4);
});

test('calls to the provider never overlap', async () => {
  let running = 0, most = 0;
  const fetchImpl = async () => {
    most = Math.max(most, ++running);
    await new Promise((r) => setTimeout(r, 5));
    running--;
    return reply({ rows: [] }, { cost: 1 })();
  };
  await Promise.all([1, 2, 3].map(() => findLocalBusinesses({ query: 'a', location: 'b' }, ctx({ fetchImpl }))));
  assert.equal(most, 1);
});

test('people: at most 10, work contact details only', async () => {
  process.env.PROSPECT_DAILY_CAP_USD = '1';
  replies = [reply({ data: [
    person(1, { value: 'a@x.co.id', status: 'valid' }), person(2, { value: 'b@x.co.id', status: 'accept_all' }),
    person(3, { value: 'private@gmail.com', status: 'valid' }), person(4, null), ...Array.from({ length: 20 }, (_, i) => person(i + 5, null)),
  ] }, { cost: 23750 })];
  const out = await findCompanyPeople({ website: 'https://www.x.co.id/team', title: 'Director', limit: 50 }, ctx());
  assert.deepEqual(calls[0].args, { where: { company: { domain: 'x.co.id' }, person: { title: 'Director' } }, limit: 10 });
  assert.equal(out.people.length, 10);
  assert.deepEqual(out.people.slice(0, 4).map((p) => [p.work_email, p.email_ready]),
    [['a@x.co.id', true], ['b@x.co.id', false], [null, false], [null, false]]);
  assert.equal(JSON.stringify(out).includes('0812'), false);
});

test('people: needs a company or a brief', async () => {
  assert.equal((await findCompanyPeople({}, ctx())).success, false);
  assert.equal((await findCompanyPeople({ website: 'not a site' }, ctx())).success, false);
  assert.equal(calls.length, 0);
});

test('an unknown company is an answer, not an error', async () => {
  replies = [reply({ error: 'not_found' }, { status: 404 })];
  assert.deepEqual(await companyProfile({ website: 'x.co.id' }, ctx()), { success: true, found: false, domain: 'x.co.id' });
  assert.equal(spent, 0);
});

test('the token and the search terms stay out of results and logs', async () => {
  replies = [() => { throw new Error(`failed with ${TOKEN}`); }];
  const out = await verifyWorkEmail({ email: 'someone@x.id' }, ctx());
  const seen = JSON.stringify(out) + logs.join('');
  assert.equal(logs.length, 1);
  assert.equal(seen.includes(TOKEN) || seen.includes('someone'), false);
  assert.equal(calls[0].auth, `Bearer ${TOKEN}`);
});

test('toDomain', () => {
  assert.equal(toDomain('https://www.Example.co.id/about?x=1'), 'example.co.id');
  assert.equal(toDomain('mail.example.com'), 'mail.example.com');
  for (const bad of ['', 'localhost', 'a b.com', null]) assert.equal(toDomain(bad), null);
});
