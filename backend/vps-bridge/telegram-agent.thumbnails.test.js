// Browser screenshots in agent replies must never come from another tenant.
// Run: node --test telegram-agent.thumbnails.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbs-'));
process.env.CERVEAU_DATA_DIR = path.join(tmp, 'cerveau');
process.env.AGENT_THUMBS_DIR = path.join(tmp, 'thumbs');
process.env.CERVEAU_WEBHOOK_SECRET = 'test-secret';
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { _internals } = require('./telegram-agent');
const { streamCerveau, callCerveau } = _internals;

const root = process.env.CERVEAU_DATA_DIR;
const SHARED = path.join(root, 'agents/leads_qualifier/workspace/uploads');
const tenantFile = (tenant, name) => path.join(root, 'tenant-workspaces', tenant, 'browsing', name);
const hash = (c) => `${c.repeat(64)}.png`;
const anHourAgo = new Date(Date.now() - 3600e3);

function put(file, content, at) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  if (at) fs.utimesSync(file, at, at);
  return file;
}

test.beforeEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const ctx = { user_id: 'tenant-a', agent_type: 'leads_qualifier', session_id: 's1', internalKey: 'k', active_agents: ['leads_qualifier'] };
const chunk = (content) => ({ type: 'chunk', content });
const tool = (name) => ({ type: 'tool', name, status: 'done' });

/** Runs one streamed turn; `during` runs while the agent is working. Returns the contents of the pictures shown. */
async function streamedPictures(t, frames, { during = () => {}, message = 'hi' } = {}) {
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    body: Readable.from((async function* () {
      during();
      for (const f of [...frames, { type: 'done' }]) yield Buffer.from(`data: ${JSON.stringify(f)}\n\n`);
    })()),
  }));
  let out = '';
  const res = {
    status() { return res; }, setHeader() {}, flushHeaders() {}, on() {},
    write(c) { out += c; return true; }, end() { res.writableEnded = true; },
  };
  assert.equal(await streamCerveau(ctx, message, res), true);
  return pictures(out);
}

const pictures = (text) => [...text.matchAll(/thumbnails\/([0-9a-f-]{36})/g)]
  .map((m) => fs.readFileSync(path.join(process.env.AGENT_THUMBS_DIR, `${m[1]}.png`), 'utf8'));

test('another tenant\'s screenshot taken at the same time is not shown', async (t) => {
  const during = () => { put(path.join(SHARED, hash('b')), 'tenant B'); };
  assert.deepEqual(await streamedPictures(t, [chunk('Done.')], { during }), []);
});

test('a capture without a new file does not fall back to the newest shared one', async (t) => {
  put(path.join(SHARED, hash('b')), 'tenant B', anHourAgo);
  assert.deepEqual(await streamedPictures(t, [tool('obscura__browser_capture'), chunk('Done.')]), []);
});

test('naming another tenant\'s file does not publish it', async (t) => {
  const other = put(tenantFile('tenant-b', 'x.png'), 'tenant B');
  const sideways = path.join(root, 'tenant-workspaces', 'tenant-a', '..', 'tenant-b', 'browsing', 'x.png');
  const old = put(path.join(SHARED, hash('c')), 'tenant B', anHourAgo);
  fs.mkdirSync(path.dirname(tenantFile('tenant-a', 'x')), { recursive: true });
  fs.symlinkSync(other, tenantFile('tenant-a', 'link.png'));
  const reply = `${other} ${root}/tenant-workspaces/tenant-a/../tenant-b/browsing/x.png ${sideways} ${old} uploads/${hash('c')} ${tenantFile('tenant-a', 'link.png')}`;
  assert.deepEqual(await streamedPictures(t, [chunk(reply)]), []);
});

test('the blocking path follows the same rules', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => {
    put(path.join(SHARED, hash('b')), 'tenant B');
    put(tenantFile('tenant-a', 'mine.png'), 'tenant A');
    return { ok: true, json: async () => ({ response: 'Done.' }) };
  });
  const { reply } = await callCerveau(ctx, 'hi');
  assert.deepEqual(pictures(reply), ['tenant A']);
});

test('the turn\'s own screenshots are shown once each', async (t) => {
  const during = () => {
    put(path.join(SHARED, hash('a')), 'named in the reply');
    put(tenantFile('tenant-a', 'mine.png'), 'own folder');
  };
  const reply = `See uploads/${hash('a')} and ${path.join(SHARED, hash('a'))}`;
  assert.deepEqual((await streamedPictures(t, [chunk(reply)], { during })).sort(), ['named in the reply', 'own folder']);
});
