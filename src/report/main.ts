/**
 * Build the results page for a run:
 *   SIM_RUN_ID=run-1 npm run report
 * Writes results/<run>/index.html, summary.json and records.jsonl.
 * Flagsmith's numbers are included when FLAGSMITH_ADMIN_TOKEN is set.
 *
 * Rebuild a committed page without Redis or Flagsmith (uses the saved
 * records.jsonl and the Flagsmith numbers saved in summary.json):
 *   SIM_RUN_ID=run-1 REPORT_OFFLINE=1 npm run report
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Redis } from 'ioredis';
import { loadConfig } from '../config.js';
import { FlagsmithAdminApi } from '../flagsmith/adminApi.js';
import { buildCustomers } from '../sim/customers.js';
import { readRunMeta } from '../sim/runMeta.js';
import { readRecords } from '../worker/outcomeStore.js';
import type { JobRecord } from '../worker/processor.js';
import { analyze } from './analysis.js';
import { parseResults, type FlagsmithResults } from './flagsmithResults.js';
import { renderHtml } from './render.js';
import { summarizeRun } from './stats.js';

const cfg = loadConfig();
const runId = process.env.SIM_RUN_ID;
if (!runId) throw new Error('Set SIM_RUN_ID');

const dir = join('results', runId);
const offline = process.env.REPORT_OFFLINE === '1';
let records: JobRecord[];
let meta: { customers: number; seed: number; spreadMs: number } | undefined;
if (offline) {
  records = readFileSync(join(dir, 'records.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as JobRecord);
} else {
  const redis = new Redis(cfg.redisUrl);
  records = await readRecords(redis, runId);
  meta = await readRunMeta(redis, runId);
  await redis.quit();
}
const summary = summarizeRun(runId, records);
// The workload is rebuilt from its settings. Offline, use the settings saved with the run.
const saved =
  offline && existsSync(join(dir, 'summary.json'))
    ? (JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')) as {
        workload?: { customers: number; seed: number; spreadMs: number };
        flagsmith?: FlagsmithResults;
        metricIds?: { onTime: number; rateLimited: number; latency: number };
      })
    : undefined;
const workload =
  saved?.workload ??
  (meta
    ? { customers: meta.customers, seed: meta.seed, spreadMs: meta.spreadMs }
    : { customers: cfg.sim.customers, seed: cfg.seed, spreadMs: cfg.sim.spreadMs });
const customers = buildCustomers(workload.customers, { seed: workload.seed, spreadMs: workload.spreadMs });
const expectedJobs = customers.reduce((n, c) => n + c.jobs.length, 0);
const analysis = analyze(records, customers);

let flagsmith: FlagsmithResults | undefined;
let metricIds: { onTime: number; rateLimited: number; latency: number } | undefined;
const token = process.env.FLAGSMITH_ADMIN_TOKEN;
if (saved) {
  flagsmith = saved.flagsmith;
  metricIds = saved.metricIds;
} else if (token) {
  const env = Object.fromEntries(
    readFileSync('.env.flagsmith', 'utf8')
      .split('\n')
      .filter((l) => l.includes('='))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );
  const api = new FlagsmithAdminApi({ apiUrl: env.FLAGSMITH_API_URL!, token });
  const envKey = env.FLAGSMITH_ENVIRONMENT_KEY!;
  flagsmith = parseResults(await api.getResults(envKey, Number(env.FLAGSMITH_EXPERIMENT_ID)));
  const metrics = await api.request<
    | Array<{ id: number; definition: { event: string } }>
    | { results: Array<{ id: number; definition: { event: string } }> }
  >('GET', `environments/${envKey}/experiment-metrics/`);
  const list = Array.isArray(metrics) ? metrics : metrics.results;
  const idOf = (event: string) => list.find((m) => m.definition.event === event)?.id ?? -1;
  metricIds = {
    onTime: idOf('job_done_within_60s'),
    rateLimited: idOf('provider_429s_per_job'),
    latency: idOf('job_latency_seconds'),
  };
}

mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, 'records.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
writeFileSync(
  join(dir, 'summary.json'),
  JSON.stringify({ workload, summary, expectedJobs, flagsmith, metricIds, analysis }, null, 2),
);
writeFileSync(
  join(dir, 'index.html'),
  renderHtml({ summary, expectedJobs, flagsmith, metricIds, analysis, generatedAt: new Date() }),
);
console.log(`wrote ${dir}/index.html (${records.length}/${expectedJobs} jobs)`);
