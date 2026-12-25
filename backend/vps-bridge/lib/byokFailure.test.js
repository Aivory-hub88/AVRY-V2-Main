const test = require('node:test');
const assert = require('node:assert/strict');
const { messageForStatus, explainUserKeyFailure, GENERIC } = require('./byokFailure');

const reply = (status, data) => ({ status, json: async () => ({ data }) });
/** A fake OpenRouter: `auth` answers /auth/key, `credits` answers /credits. */
const fakeFetch = (auth, credits) => async (url) => (url.endsWith('/auth/key') ? auth : credits);
const healthyKey = reply(200, { limit_remaining: null });

test('each key problem gets its own message, anything else stays generic', () => {
  assert.match(messageForStatus(401), /rejected/);
  assert.match(messageForStatus(402), /out of credits/);
  assert.match(messageForStatus(403, 'Key limit exceeded'), /spending limit/);
  assert.match(messageForStatus(403, 'forbidden'), /refused/);
  assert.match(messageForStatus(429), /rate-limiting/);
  assert.equal(messageForStatus(500), GENERIC);
});

test('a rejected, capped or empty key replaces the fallback message', async () => {
  assert.match(await explainUserKeyFailure('k', 'fb', 't', fakeFetch(reply(401))), /rejected/);
  assert.match(await explainUserKeyFailure('k', 'fb', 't', fakeFetch(reply(200, { limit_remaining: 0 }))), /spending limit/);
  assert.match(
    await explainUserKeyFailure('k', 'fb', 't', fakeFetch(healthyKey, reply(200, { total_credits: 5, total_usage: 5 }))),
    /out of credits/,
  );
});

test('the fallback stands when the key is fine, missing, or cannot be checked', async () => {
  const funded = reply(200, { total_credits: 5, total_usage: 1 });
  assert.equal(await explainUserKeyFailure('k', 'fb', 't', fakeFetch(healthyKey, funded)), 'fb');
  assert.equal(await explainUserKeyFailure('', 'fb', 't', () => assert.fail('must not call out')), 'fb');
  assert.equal(await explainUserKeyFailure('k', 'fb', 't', async () => { throw new Error('offline'); }), 'fb');
});
