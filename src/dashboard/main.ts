/**
 * Live dashboard for a run:
 *   npm run dashboard        then open http://127.0.0.1:4020
 *
 * Reads the job log and per second counters from Redis. With .env.flagsmith
 * loaded it also shows the kill switch; with FLAGSMITH_ADMIN_TOKEN set it shows
 * the experiment and Flagsmith's latest result, and the page can flip the kill
 * switch.
 */
import { existsSync, readFileSync } from 'node:fs';
import { Redis } from 'ioredis';
import { loadConfig } from '../config.js';
import { KILL_SWITCH_FLAG, VARIANT_KEY } from '../experiment.js';
import { FlagsmithAdminApi } from '../flagsmith/adminApi.js';
import { FlagsmithGateway } from '../flagsmith/gateway.js';
import { envNumber } from '../lib/env.js';
import { parseResults } from '../report/flagsmithResults.js';
import { buildCustomers } from '../sim/customers.js';
import { readRunMeta } from '../sim/runMeta.js';
import { recordsKey } from '../worker/outcomeStore.js';
import type { JobRecord } from '../worker/processor.js';
import { readTelemetry } from '../worker/telemetry.js';
import { createDashboardServer } from './server.js';
import { buildState, type FlagsmithPanel } from './state.js';

const cfg = loadConfig();
const port = envNumber('DASHBOARD_PORT', 4020);
const redis = new Redis(cfg.redisUrl);
/** Used only for runs started before the simulator saved its settings. */
const defaultExpectedJobs = buildCustomers(cfg.sim.customers, { seed: cfg.seed, spreadMs: cfg.sim.spreadMs }).reduce(
  (n, c) => n + c.jobs.length,
  0,
);

const fileEnv: Record<string, string> = existsSync('.env.flagsmith')
  ? Object.fromEntries(
      readFileSync('.env.flagsmith', 'utf8')
        .split('\n')
        .filter((l) => l.includes('='))
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    )
  : {};
const serverKey = process.env.FLAGSMITH_SERVER_KEY || fileEnv.FLAGSMITH_SERVER_KEY;
const apiUrl = process.env.FLAGSMITH_API_URL || fileEnv.FLAGSMITH_API_URL || cfg.flagsmith.apiUrl;
const envKey = fileEnv.FLAGSMITH_ENVIRONMENT_KEY;
const experimentId = Number(fileEnv.FLAGSMITH_EXPERIMENT_ID);
const token = process.env.FLAGSMITH_ADMIN_TOKEN;

const flags = serverKey ? new FlagsmithGateway({ serverKey, apiUrl, refreshSeconds: 2 }) : undefined;
const admin = token && envKey ? new FlagsmithAdminApi({ apiUrl, token }) : undefined;

/** Job logs only grow, so keep what was read and fetch the tail. */
const cache = new Map<string, JobRecord[]>();
async function recordsFor(runId: string): Promise<JobRecord[]> {
  const have = cache.get(runId) ?? [];
  const tail = await redis.lrange(recordsKey(runId), have.length, -1);
  const all = have.concat(tail.map((r) => JSON.parse(r) as JobRecord));
  cache.set(runId, all);
  return all;
}

let panelCache: { at: number; panel: Omit<FlagsmithPanel, 'killSwitchOn'> } | undefined;
async function adminPanel(): Promise<Omit<FlagsmithPanel, 'killSwitchOn'>> {
  if (!admin || !envKey) return { experiment: null, primary: null, canControl: false };
  if (panelCache && Date.now() - panelCache.at < 10_000) return panelCache.panel;
  let experiment: FlagsmithPanel['experiment'] = null;
  let primary: FlagsmithPanel['primary'] = null;
  try {
    const e = (await admin.listExperiments(envKey)).find((x) => x.id === experimentId);
    if (e) experiment = { name: e.name, status: e.status, rolloutDecision: e.rollout_decision };
    const results = parseResults(await admin.getResults(envKey, experimentId));
    const metrics = await admin.request<
      | Array<{ id: number; definition: { event: string } }>
      | { results: Array<{ id: number; definition: { event: string } }> }
    >('GET', `environments/${envKey}/experiment-metrics/`);
    const list = Array.isArray(metrics) ? metrics : metrics.results;
    const onTimeId = list.find((m) => m.definition.event === 'job_done_within_60s')?.id;
    const inf = results?.metrics.find((m) => m.metric_id === onTimeId)?.inference[VARIANT_KEY];
    if (inf) primary = { lift: inf.lift, ciLow: inf.ci_low, ciHigh: inf.ci_high, chanceToWin: inf.chance_to_win };
  } catch (err) {
    console.error(`flagsmith admin read failed: ${(err as Error).message}`);
  }
  const panel = { experiment, primary, canControl: true };
  panelCache = { at: Date.now(), panel };
  return panel;
}

const server = createDashboardServer({
  async listRuns() {
    const runs: Array<{ id: string; last: number }> = [];
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'pw:run:*:records', 'COUNT', 500);
      cursor = next;
      for (const key of keys) {
        const last = await redis.lindex(key, -1);
        runs.push({
          id: key.slice('pw:run:'.length, -':records'.length),
          last: last ? JSON.parse(last).finishedAt : 0,
        });
      }
    } while (cursor !== '0');
    return runs.sort((a, b) => b.last - a.last).map((r) => r.id);
  },
  async loadState(runId) {
    const [meta, records, telemetry, panel, killSwitchOn] = await Promise.all([
      readRunMeta(redis, runId),
      recordsFor(runId),
      readTelemetry(redis, runId),
      adminPanel(),
      flags ? flags.isPaused().catch(() => null) : Promise.resolve(null),
    ]);
    return buildState(records, telemetry, {
      runId,
      expectedJobs: meta?.jobs ?? defaultExpectedJobs,
      flagsmith: flags || admin ? { ...panel, killSwitchOn } : null,
    });
  },
  ...(admin && envKey ? { setKillSwitch: (on: boolean) => admin.setFlagEnabled(envKey, KILL_SWITCH_FLAG, on) } : {}),
});

server.listen(port, '127.0.0.1', () => {
  console.log(`dashboard on http://127.0.0.1:${port}${admin ? ' (kill switch control on)' : ''}`);
});
const stop = async () => {
  server.close();
  await flags?.close();
  await redis.quit();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
