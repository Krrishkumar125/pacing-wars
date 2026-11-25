/**
 * Traffic generator: builds the simulated customers and enqueues each one's
 * bursts of LLM jobs at their scheduled times. Job ids are deterministic
 * (run, customer, sequence), so re-running the same run id adds nothing twice.
 *
 *   SIM_RUN_ID=run-1 npm run simulate
 */
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { QUEUE_NAME, loadConfig } from '../config.js';
import { realClock } from '../lib/clock.js';
import type { LlmJobData } from '../worker/processor.js';
import { buildCustomers } from './customers.js';
import { writeRunMeta } from './runMeta.js';

const cfg = loadConfig();
const runId = process.env.SIM_RUN_ID || `run-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}`;
const connection = new Redis(cfg.redisUrl, { maxRetriesPerRequest: null });
const queue = new Queue<LlmJobData>(QUEUE_NAME, {
  connection,
  defaultJobOptions: { attempts: 1, removeOnComplete: true, removeOnFail: 1000 },
});

const customers = buildCustomers(cfg.sim.customers, { seed: cfg.seed, spreadMs: cfg.sim.spreadMs });
const schedule = customers
  .flatMap((c) => c.jobs.map((j) => ({ customerId: c.id, ...j })))
  .sort((a, b) => a.atMs - b.atMs);

console.log(
  JSON.stringify({
    runId,
    customers: customers.length,
    jobs: schedule.length,
    spreadMs: cfg.sim.spreadMs,
    seed: cfg.seed,
  }),
);

const start = realClock.now();
await writeRunMeta(connection, runId, {
  customers: customers.length,
  seed: cfg.seed,
  spreadMs: cfg.sim.spreadMs,
  jobs: schedule.length,
  startedAt: start,
});
for (let i = 0; i < schedule.length;) {
  const due = schedule[i]!.atMs;
  const wait = start + due - realClock.now();
  if (wait > 0) await realClock.sleep(wait);
  const batch = [];
  while (i < schedule.length && schedule[i]!.atMs <= realClock.now() - start) batch.push(schedule[i++]!);
  const now = realClock.now();
  await queue.addBulk(
    batch.map((j) => ({
      name: 'llm',
      data: {
        runId,
        customerId: j.customerId,
        seq: j.seq,
        promptTokens: j.promptTokens,
        maxTokens: j.maxTokens,
        enqueuedAt: now,
      },
      opts: { jobId: `${runId}-${j.customerId}-${j.seq}` },
    })),
  );
}
console.log(`enqueued ${schedule.length} jobs in ${Math.round((realClock.now() - start) / 1000)} s`);
await queue.close();
await connection.quit();
