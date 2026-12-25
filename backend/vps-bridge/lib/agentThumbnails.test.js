const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbs-lib-'));
process.env.CERVEAU_DATA_DIR = path.join(tmp, 'cerveau');
process.env.AGENT_THUMBS_DIR = path.join(tmp, 'thumbs');
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { createTurnThumbnails, findPageUrl, hideServerPaths, isPublicPageUrl } = require('./agentThumbnails');

const ctx = { user_id: 'tenant-a', agent_type: 'leads_qualifier' };
const resolvesTo = (...ips) => async () => ips.map((address) => ({ address }));

test('only pages on public addresses may be opened', async () => {
  const pub = resolvesTo('93.184.216.34');
  assert.equal(await isPublicPageUrl('https://example.com/a', pub), true);
  assert.equal(await isPublicPageUrl('http://example.com', pub), true);
  for (const url of ['http://127.0.0.1:3003/', 'http://2130706433/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/',
    'http://169.254.169.254/latest', 'http://10.0.0.5', 'http://172.18.0.2:8081', 'ftp://example.com', 'file:///etc/passwd',
    'https://user:pw@example.com', 'nonsense']) {
    assert.equal(await isPublicPageUrl(url, pub), false, url);
  }
  assert.equal(await isPublicPageUrl('http://sneaky.example', resolvesTo('127.0.0.1')), false);
  assert.equal(await isPublicPageUrl('http://sneaky.example', resolvesTo('93.184.216.34', '10.0.0.1')), false);
  assert.equal(await isPublicPageUrl('http://gone.example', async () => { throw new Error('ENOTFOUND'); }), false);
});

test('an internal page is never handed to the browser', async () => {
  const thumbnails = createTurnThumbnails(ctx, { takeScreenshot: () => assert.fail('must not open'), lookup: resolvesTo('127.0.0.1') });
  assert.deepEqual(await thumbnails.fromPage('http://localhost:3003/health'), []);
  assert.deepEqual(await thumbnails.fromPage(null), []);
});

test('a page is captured once, under an id that cannot be derived from it', async () => {
  let shots = 0;
  const opts = { takeScreenshot: async () => { shots++; return Buffer.from('png'); }, lookup: resolvesTo('93.184.216.34') };
  const thumbnails = createTurnThumbnails(ctx, opts);
  const [first] = await thumbnails.fromPage('https://example.com');
  assert.match(first, /^\/api\/v1\/sandbox\/thumbnails\/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.equal(fs.readFileSync(path.join(process.env.AGENT_THUMBS_DIR, `${path.basename(first)}.png`), 'utf8'), 'png');
  assert.deepEqual(await thumbnails.fromPage('https://example.com'), []);
  assert.equal(shots, 1);
  assert.equal(thumbnails.count, 1);
  const [again] = await createTurnThumbnails(ctx, opts).fromPage('https://example.com');
  assert.notEqual(again, first);
});

test('a missing browser gives no picture instead of an error', async () => {
  const thumbnails = createTurnThumbnails(ctx, { lookup: resolvesTo('93.184.216.34') });
  assert.deepEqual(await thumbnails.fromPage('https://example.com'), []);
});

test('the page comes from the message first, then the reply', () => {
  assert.equal(findPageUrl('look at https://a.example/x.', 'https://b.example'), 'https://a.example/x');
  assert.equal(findPageUrl('hi', 'see (https://b.example), ok'), 'https://b.example');
  assert.equal(findPageUrl('hi', ''), null);
});

test('internal file names are replaced by plain ones', () => {
  const id = '0a'.repeat(32);
  const dir = '/home/x/.data/agents/leads_qualifier/workspace/uploads';
  for (const [text, shown] of [
    [`saved as a PDF at uploads/${id}.pdf.`, 'saved as a PDF at document.pdf.'],
    [`**${id}.docx**`, '**document.docx**'],
    [`File:${dir}/${id}.pdf`, 'File:document.pdf'],
    [`uploads/${id}.pdf and \`uploads/${id}.jpg\``, 'document.pdf and `image.jpg`'],
    [`https://cdn.example.com/uploads/${id}.png`, `https://cdn.example.com/uploads/${id}.png`],
    [`/other/${id}.pdf sha256 ${id}`, `/other/${id}.pdf sha256 ${id}`],
  ]) assert.equal(hideServerPaths(text), shown);
});
