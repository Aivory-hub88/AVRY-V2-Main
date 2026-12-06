/**
 * Who may read a queued job's result (diagnostic, blueprint, roadmap).
 *
 * Before this, GET /<kind>/result/:jobId answered anyone who could reach the
 * bridge, and BullMQ handed out sequential ids, so results could be read by
 * counting. Two defences, both here:
 *   1. newJobId(): an unguessable id instead of the queue's counter.
 *   2. canReadJob(): the result is only returned to the dashboard caller
 *      (see lib/callerAuth.js) that enqueued the job. Anything else gets the
 *      same 404 as a missing job, so the endpoint does not confirm that an id
 *      exists. A job queued without a verified caller has no owner and is not
 *      readable by anyone.
 *
 * With BRIDGE_CALLER_TOKEN unset (local dev) caller identity cannot exist, so
 * the check steps aside, exactly as callerAuth does.
 */
const crypto = require('node:crypto');

function newJobId() {
  return crypto.randomUUID();
}

function canReadJob(job, callerUserId, secret = process.env.BRIDGE_CALLER_TOKEN) {
  if (!job) return false;
  if (!secret) return true;
  const owner = job.data && job.data.callerUserId;
  return typeof owner === 'string' && owner.length > 0 && owner === callerUserId;
}

module.exports = { newJobId, canReadJob };
