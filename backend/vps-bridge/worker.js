'use strict';
/**
 * BullMQ worker for deep-diagnostic AND blueprint-generation jobs. Run as its
 * own PM2 process: pm2 start worker.js --name diag-worker
 * Shares the bridge's env (OPENROUTER_API_KEY, REDIS_*, DIAGNOSTIC_MODEL,
 * ZEROCLAW_URL, INTERNAL_TOKEN).
 *
 * Two independent BullMQ Workers in one process — deliberately not two pm2
 * processes, since both are lightweight and this avoids adding a second
 * always-on process for what's still a single logical "job runner" role.
 */
require('dotenv').config();
const { Worker } = require('bullmq');
const IORedis = require('ioredis');
const { QUEUE_NAME, redisOptions, runDeepDiagnostic } = require('./lib/diagnosticQueue');
const { QUEUE_NAME: BLUEPRINT_QUEUE_NAME, runBlueprintGeneration } = require('./lib/blueprintQueue');
const { QUEUE_NAME: ROADMAP_QUEUE_NAME, runRoadmapGeneration } = require('./lib/roadmapQueue');

const concurrency = parseInt(process.env.DIAGNOSTIC_WORKER_CONCURRENCY || '5', 10);
const blueprintConcurrency = parseInt(process.env.BLUEPRINT_WORKER_CONCURRENCY || '3', 10);
const roadmapConcurrency = parseInt(process.env.ROADMAP_WORKER_CONCURRENCY || '3', 10);

const { userOpenRouterKey } = require('./lib/byokOpenRouter');
// A job names the user it was submitted for (only when the dashboard proved it);
// their own OpenRouter key, if BYOK is on, is fetched here per run and never put in Redis.
const INTERNAL_KEY = process.env.INTERNAL_TOKEN || ''; // no built-in default (fail-safe)
if (!INTERNAL_KEY) console.error('[bridge] INTERNAL_TOKEN is not set');
const keyForJob = (job) => (job.data && job.data.callerUserId ? userOpenRouterKey(job.data.callerUserId, INTERNAL_KEY) : null);

const worker = new Worker(
  QUEUE_NAME,
  async (job) => {
    console.log(`[diag-worker] processing job ${job.id}`);
    return await runDeepDiagnostic(job.data.payload, { apiKey: await keyForJob(job) });
  },
  { connection: new IORedis(redisOptions), concurrency }
);

worker.on('completed', (job) => {
  console.log(`[diag-worker] completed ${job.id} (score ${job.returnvalue?.ai_readiness_score})`);
});
worker.on('failed', (job, err) => {
  console.error(`[diag-worker] failed ${job?.id}: ${err?.message}`);
});

const blueprintWorker = new Worker(
  BLUEPRINT_QUEUE_NAME,
  async (job) => {
    console.log(`[blueprint-worker] processing job ${job.id}`);
    return await runBlueprintGeneration(job.data, { apiKey: await keyForJob(job) });
  },
  { connection: new IORedis(redisOptions), concurrency: blueprintConcurrency }
);

blueprintWorker.on('completed', (job) => {
  console.log(`[blueprint-worker] completed ${job.id} (${job.returnvalue?.content?.length || 0} chars)`);
});
blueprintWorker.on('failed', (job, err) => {
  console.error(`[blueprint-worker] failed ${job?.id}: ${err?.message}`);
});

const roadmapWorker = new Worker(
  ROADMAP_QUEUE_NAME,
  async (job) => {
    console.log(`[roadmap-worker] processing job ${job.id}`);
    return await runRoadmapGeneration(job.data, { apiKey: await keyForJob(job) });
  },
  { connection: new IORedis(redisOptions), concurrency: roadmapConcurrency }
);

roadmapWorker.on('completed', (job) => {
  console.log(`[roadmap-worker] completed ${job.id} (${job.returnvalue?.content?.length || 0} chars)`);
});
roadmapWorker.on('failed', (job, err) => {
  console.error(`[roadmap-worker] failed ${job?.id}: ${err?.message}`);
});

console.log(`[diag-worker] started, queue=${QUEUE_NAME}, concurrency=${concurrency}`);
console.log(`[blueprint-worker] started, queue=${BLUEPRINT_QUEUE_NAME}, concurrency=${blueprintConcurrency}`);
console.log(`[roadmap-worker] started, queue=${ROADMAP_QUEUE_NAME}, concurrency=${roadmapConcurrency}`);
