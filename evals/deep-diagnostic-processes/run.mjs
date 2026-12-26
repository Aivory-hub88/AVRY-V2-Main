// Runs the bridge's process extractor (backend/vps-bridge/lib/processExtraction.js) on the synthetic cases and saves
// the raw matches. Scoring happens in the dashboard, with the same validation the report uses (see README.md).
//
//   OPENROUTER_KEY_FILE=<file> node run.mjs [--runs 2] [--only holdout-3] [--budget 0.25]
import { createRequire } from 'node:module'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const px = createRequire(import.meta.url)('../../backend/vps-bridge/lib/processExtraction.js')
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : fallback
}

const keyFile = process.env.OPENROUTER_KEY_FILE
if (!keyFile) {
  console.error('set OPENROUTER_KEY_FILE to a file holding an OpenRouter key')
  process.exit(2)
}
const apiKey = readFileSync(keyFile, 'utf8').trim()
const runs = Number(arg('runs', 1))
const budget = Number(arg('budget', 0.25))
const sets = arg('only', 'cases,holdout,holdout-2,holdout-3,holdout-4,holdout-5,holdout-6').split(',')

const jobs = sets.flatMap((set) =>
  readFileSync(path.join(here, `${set}.jsonl`), 'utf8').trim().split('\n')
    .flatMap((line) => Array.from({ length: runs }, (_, run) => ({ set, run, ...JSON.parse(line) }))))
let cost = 0
const results = []

async function worker() {
  for (let job = jobs.shift(); job; job = jobs.shift()) {
    const row = { set: job.set, id: job.id, run: job.run }
    results.push(row)
    if (cost >= budget) {
      row.error = 'budget reached'
      continue
    }
    const t0 = Date.now()
    try {
      row.matches = await px.extractProcesses(job.answers, {
        apiKey,
        onUsage: (u) => { row.cost = u?.cost ?? 0; cost += row.cost },
      })
    } catch (e) {
      row.error = e.message
    }
    row.ms = Date.now() - t0
  }
}
await Promise.all(Array.from({ length: 4 }, worker))

mkdirSync(path.join(here, 'results'), { recursive: true })
const file = path.join(here, 'results', `${px.processModel().replace(/\W+/g, '-')}.json`)
results.sort((a, b) => a.set.localeCompare(b.set) || a.id.localeCompare(b.id) || a.run - b.run)
writeFileSync(file, JSON.stringify({ model: px.processModel(), cost, results }, null, 1) + '\n')
const ms = results.map((r) => r.ms ?? 0).sort((a, b) => a - b)
console.log(`${results.length} calls, ${results.filter((r) => r.error).length} errors, $${cost.toFixed(4)}, p50 ${ms[ms.length >> 1]} ms, max ${ms.at(-1)} ms`)
console.log(file)
