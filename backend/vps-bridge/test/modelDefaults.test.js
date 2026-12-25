/**
 * Guards the model defaults written in the code.
 *
 * qwen3-235b-a22b was retired by OpenRouter (404 on every call), removed from
 * the defaults in #45, and brought back by #83 when the live server's files
 * were copied into the repo. This fails if a copy like that happens again.
 *
 * When OpenRouter retires another model we used, add it to RETIRED.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const RETIRED = ['qwen/qwen3-235b-a22b', 'qwen/qwen3-4b-instruct'];

const BRIDGE = path.join(__dirname, '..');
const ROOT = path.join(BRIDGE, '..', '..');
const read = (file) => fs.readFileSync(file, 'utf8');

function bridgeSources(dir = BRIDGE) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return ['node_modules', 'test'].includes(entry.name) ? [] : bridgeSources(full);
    return entry.name.endsWith('.js') && !entry.name.endsWith('.test.js') ? [full] : [];
  });
}

/** The default in `process.env.NAME || … || 'default'`. */
function defaultOf(file, name) {
  const match = read(path.join(BRIDGE, file)).match(new RegExp(`process\\.env\\.${name}\\b(?:\\s*\\|\\|\\s*process\\.env\\.\\w+)*\\s*\\|\\|\\s*'([^']+)'`));
  assert.ok(match, `${file} has no default for ${name}`);
  return match[1];
}

test('no code or config uses a retired model', () => {
  const configs = [
    'docker-compose.production.yml', 'docker-compose.local.yml', '.env.example', '.env.production.example',
    'backend/vps-bridge/.env.example',
  ].map((file) => path.join(ROOT, file));
  const found = [];
  for (const file of [...bridgeSources(), ...configs]) {
    read(file).split('\n').forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*|#)/.test(line)) return; // comments may tell the history
      if (RETIRED.some((model) => line.includes(model))) found.push(`${path.relative(ROOT, file)}:${i + 1}`);
    });
  }
  assert.deepEqual(found, []);
});

test('diagnostic, blueprint and roadmap run on DeepSeek V4.1 Flash', () => {
  const model = 'deepseek/deepseek-v4.1-flash';
  assert.equal(defaultOf('lib/diagnosticQueue.js', 'DIAGNOSTIC_MODEL'), model);
  assert.equal(defaultOf('server.js', 'DIAGNOSTIC_MODEL'), model);
  assert.equal(defaultOf('lib/blueprintQueue.js', 'BLUEPRINT_MODEL'), model);
  assert.equal(defaultOf('lib/roadmapQueue.js', 'ROADMAP_MODEL'), model);
});

test('every failover is a different model from the primary', () => {
  for (const [file, primary, failover] of [
    ['lib/diagnosticQueue.js', 'DIAGNOSTIC_MODEL', 'DIAGNOSTIC_FALLBACK_MODEL'],
    ['lib/blueprintQueue.js', 'BLUEPRINT_MODEL', 'BLUEPRINT_FAILOVER_MODELS'],
    ['lib/roadmapQueue.js', 'ROADMAP_MODEL', 'ROADMAP_FAILOVER_MODELS'],
  ]) {
    const failovers = defaultOf(file, failover).split(',');
    assert.ok(!failovers.includes(defaultOf(file, primary)), `${file}: failover repeats the primary`);
  }
});

test('the keep-warm ping in server.js warms the models the blueprint uses', () => {
  for (const name of ['BLUEPRINT_MODEL', 'BLUEPRINT_FAILOVER_MODELS']) {
    assert.equal(defaultOf('server.js', name), defaultOf('lib/blueprintQueue.js', name));
  }
});
