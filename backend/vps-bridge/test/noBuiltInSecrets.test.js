/** This repository is public: a secret must come from the environment, never from a default in the code. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const BRIDGE = path.join(__dirname, '..');
const SECRET_DEFAULT = /process\.env\.\w*(?:PASSWORD|TOKEN|SECRET|API_KEY)\w*\s*(?:\|\||\?\?)\s*(['"`])(?!\1)/;

const sources = ['', 'lib'].flatMap((dir) =>
  fs.readdirSync(path.join(BRIDGE, dir))
    .filter((f) => f.endsWith('.js') && !f.includes('.test.'))
    .map((f) => path.join(dir, f)));

test('the pattern catches a built-in secret and allows an empty default', () => {
  assert.match("process.env.PGPASSWORD || 'x'", SECRET_DEFAULT);
  assert.match("process.env.INTERNAL_TOKEN || 'x'", SECRET_DEFAULT);
  assert.doesNotMatch("process.env.INTERNAL_TOKEN || ''", SECRET_DEFAULT);
});

test('no bridge source carries a built-in secret', () => {
  assert.ok(sources.includes('server.js') && sources.includes(path.join('lib', 'db.js')));
  const hits = sources.flatMap((f) =>
    fs.readFileSync(path.join(BRIDGE, f), 'utf8').split('\n')
      .flatMap((line, i) => (SECRET_DEFAULT.test(line) ? [`${f}:${i + 1}`] : [])));
  assert.deepEqual(hits, []);
});
