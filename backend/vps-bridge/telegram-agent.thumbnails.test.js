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
async function streamedPictures(t, frames, opts) {
  return pictures(await streamed(t, frames, opts));
}

async function streamed(t, frames, { during = () => {}, message = 'hi', files, as = ctx } = {}) {
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    body: Readable.from((async function* () {
      during();
      for (const f of [...frames, { type: 'done', files }]) yield Buffer.from(`data: ${JSON.stringify(f)}\n\n`);
    })()),
  }));
  let out = '';
  const res = {
    status() { return res; }, setHeader() {}, flushHeaders() {}, on() {},
    write(c) { out += c; return true; }, end() { res.writableEnded = true; },
  };
  assert.equal(await streamCerveau(as, message, res), true);
  return out;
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

const consoleCtx = { ...ctx, channel: 'console' };
const pdf = (c) => `${c.repeat(64)}.pdf`;
const downloads = (text) => [...text.matchAll(/artifacts\/([0-9a-f-]{36})/g)].map((m) => m[1]);
const ownedBy = (user, id) => path.join(process.env.AGENT_THUMBS_DIR, 'files', user, `${id}.pdf`);

test('a screenshot identical to an older one is still shown', async (t) => {
  const file = put(path.join(SHARED, hash('d')), 'same page', anHourAgo);
  const files = [{ path: file, mime: 'image/png', filename: 'upload.png' }];
  assert.deepEqual(await streamedPictures(t, [chunk('Done.')], { files }), ['same page']);
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ response: 'Done.', files }) }));
  assert.deepEqual(pictures((await callCerveau(ctx, 'hi')).reply), ['same page']);
});

test('a PDF is offered once, in its owner\'s folder, without its server path', async (t) => {
  const file = put(path.join(SHARED, pdf('e')), 'pdf bytes', anHourAgo);
  const files = [{ path: file, mime: 'application/pdf', filename: 'current-page.pdf' }];
  const out = await streamed(t, [chunk('Done.')], { files: [...files, ...files], as: consoleCtx });
  const [id, ...more] = downloads(out);
  assert.equal(more.length, 0);
  assert.equal(fs.readFileSync(ownedBy('tenant-a', id), 'utf8'), 'pdf bytes');
  assert.ok(!out.includes(root));

  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ response: `Saved to ${file}.`, files }) }));
  const { reply } = await callCerveau(consoleCtx, 'hi');
  assert.match(reply, /^Saved to document\.pdf\.\n/);
  assert.equal(downloads(reply).length, 1);
});

test('a PDF gets no link outside the Console', async (t) => {
  const file = put(path.join(SHARED, pdf('e')), 'pdf bytes');
  assert.deepEqual(downloads(await streamed(t, [chunk('Done.')], { files: [{ path: file }] })), []);
});

test('only produced files inside an agent\'s upload folder can be listed', async (t) => {
  const outside = put(path.join(root, 'secrets', pdf('f')), 'secret');
  const otherTenant = put(tenantFile('tenant-b', pdf('f')), 'tenant B');
  const wrongName = put(path.join(SHARED, 'config.pdf'), 'secret');
  const link = path.join(SHARED, pdf('a'));
  fs.symlinkSync(outside, link);
  const files = [outside, otherTenant, wrongName, link, `${SHARED}/../../../../secrets/${pdf('f')}`, '/gone.pdf', 7]
    .map((p) => ({ path: p })).concat([null]);
  const out = await streamed(t, [chunk('Done.')], { files, as: consoleCtx });
  assert.deepEqual([...downloads(out), ...pictures(out)], []);
  assert.deepEqual(downloads(await streamed(t, [chunk('Done.')], { files: 'nonsense', as: consoleCtx })), []);
});

test('a PDF only named in the text is not published', async (t) => {
  const file = put(path.join(SHARED, pdf('b')), 'tenant B');
  assert.deepEqual(downloads(await streamed(t, [chunk(`See ${file}`)], { files: [], as: consoleCtx })), []);
});

test('the same picture from two sources is shown once', async (t) => {
  const mine = put(tenantFile('tenant-a', 'mine.png'), 'same picture');
  const listed = put(path.join(SHARED, hash('d')), 'same picture');
  assert.deepEqual(await streamedPictures(t, [chunk(`See ${mine}`)], { files: [{ path: listed }] }), ['same picture']);
});
