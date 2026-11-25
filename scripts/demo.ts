/**
 * One command demo: starts the fake LLM API, a worker and the live dashboard,
 * sends a short burst of simulated traffic, waits until every job is recorded
 * and writes the results page. Needs Redis and a bootstrapped Flagsmith
 * environment (.env.flagsmith from `npm run bootstrap`).
 *
 *   npm run demo                       # 120 customers over 60 s
 *   SIM_CUSTOMERS=320 SIM_SPREAD_MS=180000 SIM_RUN_ID=run-1 npm run demo
 *
 * Ctrl-C stops everything. The dashboard stays up after the run until then.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { Redis } from 'ioredis';
import { buildCustomers } from '../src/sim/customers.js';
import { recordsKey } from '../src/worker/outcomeStore.js';

if (!existsSync('.env.flagsmith')) {
  console.error('No .env.flagsmith yet. Run `npm run bootstrap` and `npm run experiment -- start` first (see README).');
  process.exit(1);
}
const fileEnv = Object.fromEntries(
  readFileSync('.env.flagsmith', 'utf8')
    .split('\n')
    .filter((l) => l.includes('='))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
);
const runId = process.env.SIM_RUN_ID || `demo-${new Date().toISOString().slice(5, 19).replace(/[:T]/g, '-')}`;
const env: NodeJS.ProcessEnv = {
  ...fileEnv,
  ...process.env,
  SIM_RUN_ID: runId,
  SIM_CUSTOMERS: process.env.SIM_CUSTOMERS || '120',
  SIM_SPREAD_MS: process.env.SIM_SPREAD_MS || '60000',
};
const seed = Number(env.SIM_SEED || 42);
const expected = buildCustomers(Number(env.SIM_CUSTOMERS), { seed, spreadMs: Number(env.SIM_SPREAD_MS) }).reduce(
  (n, c) => n + c.jobs.length,
  0,
);

const children: ChildProcess[] = [];
function run(name: string, file: string): ChildProcess {
  const child = spawn(process.execPath, ['--import', 'tsx', file], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const tag = `[${name}]`.padEnd(11);
  const out = (chunk: Buffer) =>
    chunk
      .toString()
      .split('\n')
      .filter(Boolean)
      .forEach((line) => console.log(`${tag} ${line}`));
  child.stdout!.on('data', out);
  child.stderr!.on('data', out);
  children.push(child);
  return child;
}
const stopAll = () => {
  for (const c of children) c.kill('SIGTERM');
};
process.on('SIGINT', () => {
  stopAll();
  process.exit(0);
});

const exited = (c: ChildProcess) => new Promise<number>((resolve) => c.on('exit', (code) => resolve(code ?? 1)));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

run('fake-llm', 'src/fake-llm/main.ts');
run('worker', 'src/worker/main.ts');
run('dashboard', 'src/dashboard/main.ts');
await sleep(3_000);
console.log(
  `[demo]      run ${runId}: ${env.SIM_CUSTOMERS} customers, ${expected} jobs. Watch http://127.0.0.1:${env.DASHBOARD_PORT || 4020}/?run=${runId}`,
);
const simCode = await exited(run('simulate', 'src/sim/main.ts'));
if (simCode !== 0) {
  stopAll();
  throw new Error(`simulator exited with ${simCode}`);
}

const redis = new Redis(env.REDIS_URL || 'redis://127.0.0.1:6379');
let last = -1;
let still = 0;
for (;;) {
  const n = await redis.llen(recordsKey(runId));
  if (n >= expected) break;
  still = n === last ? still + 1 : 0;
  if (still > 120) {
    console.log(`[demo]      no progress for 2 minutes at ${n}/${expected} jobs, writing a partial page`);
    break;
  }
  last = n;
  await sleep(1_000);
}
await redis.quit();
await exited(run('report', 'src/report/main.ts'));
console.log(`[demo]      done. Results page: results/${runId}/index.html. Dashboard stays up, Ctrl-C to stop.`);
