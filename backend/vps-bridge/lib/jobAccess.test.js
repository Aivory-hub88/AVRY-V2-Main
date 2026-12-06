// Run: node --test lib/jobAccess.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { newJobId, canReadJob } = require('./jobAccess');

const S = 'shhh-shared-secret';
const job = (owner) => ({ data: owner === undefined ? {} : { callerUserId: owner } });

test('the owner reads their own job', () => {
  assert.equal(canReadJob(job('user_1'), 'user_1', S), true);
});

test('another user, an anonymous caller, or a missing job gets nothing', () => {
  assert.equal(canReadJob(job('user_1'), 'user_2', S), false, 'other user');
  assert.equal(canReadJob(job('user_1'), undefined, S), false, 'anonymous');
  assert.equal(canReadJob(null, 'user_1', S), false, 'no job');
});

test('a job queued without a verified caller is readable by nobody', () => {
  assert.equal(canReadJob(job(undefined), 'user_1', S), false);
  assert.equal(canReadJob(job(undefined), undefined, S), false);
  assert.equal(canReadJob(job(''), '', S), false);
});

test('with no secret configured (local dev) the check steps aside', () => {
  assert.equal(canReadJob(job(undefined), undefined, ''), true);
  assert.equal(canReadJob(job('user_1'), undefined, undefined), true);
});

test('job ids are unguessable, not a counter', () => {
  const a = newJobId();
  assert.match(a, /^[0-9a-f-]{36}$/);
  assert.notEqual(a, newJobId());
});
