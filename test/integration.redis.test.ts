/**
 * End to end without Flagsmith: real Redis, BullMQ, the fake provider and both
 * strategies, on a 1-second rate window so it runs in seconds.
 * Skipped when Redis is not reachable (REDIS_URL, default localhost).
 */
import type { AddressInfo } from 'node:net';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { createPacer } from 'llm-pacer';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CONTROL_VALUE, VARIANT_VALUE, type Strategy } from '../src/experiment.js';
import { createFakeLlmServer } from '../src/fake-llm/server.js';
import type { ExperimentGateway, JobMetrics } from '../src/flagsmith/gateway.js';
import { realClock } from '../src/lib/clock.js';
import { createChatClient } from '../src/llm/client.js';
import { FullJitterRetry } from '../src/strategies/fullJitterRetry.js';
import { TokenPacing } from '../src/strategies/tokenPacing.js';
import { createLlmWorker } from '../src/worker/createWorker.js';
import { RedisOutcomeStore, readRecords } from '../src/worker/outcomeStore.js';
import type { LlmJobData } from '../src/worker/processor.js';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
const probe = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null });
const redisUp = await probe.connect().then(
  () => true,
  () => false,
);

const PLAN = { rpm: 10, tpm: 2_000 }; // per 1-second window

describe.skipIf(!redisUp)('queue + fake provider + both strategies (Redis)', () => {
  const runId = `it-${Date.now()}`;
  const queueName = `pw-test-${Date.now()}`;
  const events: JobMetrics[] = [];
  let paused = false;
  const calledKeys: string[] = [];
  const gateway: ExperimentGateway = {
    strategyFor: async (id) => (id.endsWith('1') ? VARIANT_VALUE : CONTROL_VALUE),
    isPaused: async () => paused,
    recordJob: (m) => events.push(m),
    close: async () => {},
  };
  const { server, stats } = createFakeLlmServer({
    limitsForKey: (k) => (k.startsWith('cust-') ? PLAN : undefined),
    limiter: { windowMs: 1_000 },
    baseLatencyMs: 5,
    msPerToken: 0,
  });
  const connection = new Redis(REDIS_URL, { maxRetriesPerRequest: null });
  const queue = new Queue<LlmJobData>(queueName, {
    connection,
    defaultJobOptions: { attempts: 1, removeOnComplete: true },
  });
  let worker: ReturnType<typeof createLlmWorker>;

  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const http = createChatClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const chat: typeof http = (req) => {
      calledKeys.push(req.apiKey);
      return http(req);
    };
    const strategies: Record<Strategy, ReturnType<typeof Object>> = {
      [CONTROL_VALUE]: new FullJitterRetry({ baseMs: 100, capMs: 3_000, maxAttempts: 40 }),
      [VARIANT_VALUE]: new TokenPacing({
        pacerFor: (id) =>
          createPacer({
            name: `${runId}:${id}`,
            redis: probe,
            limits: { rpm: 9, tpm: 1_800 },
            windowMs: 1_000,
            jitterMs: 5,
          }),
      }),
    };
    worker = createLlmWorker({
      queueName,
      connection,
      concurrency: 50,
      pausedRecheckMs: 200,
      strategiesFor: () => strategies as never,
      deps: { gateway, chat, outcomes: new RedisOutcomeStore(probe), clock: realClock },
    });
  });

  afterAll(async () => {
    await worker?.close();
    await queue.obliterate({ force: true }).catch(() => {});
    await queue.close();
    await new Promise<void>((r) => server.close(() => r()));
    await connection.quit();
    await probe.quit();
  });

  it('runs a burst for one customer per arm, records every job once, and pacing gets fewer 429s', async () => {
    const now = Date.now();
    const jobs = ['cust-0000', 'cust-0001'].flatMap((customerId) =>
      Array.from({ length: 12 }, (_, seq) => ({
        name: 'llm',
        data: { runId, customerId, seq, promptTokens: 150, maxTokens: 100, enqueuedAt: now },
        opts: { jobId: `${runId}-${customerId}-${seq}` },
      })),
    );
    await queue.addBulk(jobs);
    await queue.addBulk(jobs); // same ids again: must be ignored

    const deadline = Date.now() + 30_000;
    let records = await readRecords(probe, runId);
    while (records.length < 24 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      records = await readRecords(probe, runId);
    }
    expect(records).toHaveLength(24);
    expect(new Set(records.map((r) => r.jobId)).size).toBe(24);
    expect(events).toHaveLength(24);

    const by = (s: Strategy) => records.filter((r) => r.strategy === s);
    expect(by(CONTROL_VALUE)).toHaveLength(12);
    expect(by(VARIANT_VALUE).every((r) => r.ok)).toBe(true);
    const sum429 = (s: Strategy) => by(s).reduce((n, r) => n + r.rateLimited, 0);
    expect(sum429(CONTROL_VALUE)).toBeGreaterThan(0);
    expect(sum429(VARIANT_VALUE)).toBeLessThan(sum429(CONTROL_VALUE));
    expect(stats.rateLimited).toBe(sum429(CONTROL_VALUE) + sum429(VARIANT_VALUE));
  }, 40_000);

  it('kill switch parks jobs without calling the provider, and they finish after it is turned off', async () => {
    paused = true;
    const id = `${runId}-cust-0009-k`;
    await queue.add(
      'llm',
      { runId: `${runId}-k`, customerId: 'cust-0009', seq: 0, promptTokens: 50, maxTokens: 10, enqueuedAt: Date.now() },
      { jobId: id },
    );
    await new Promise((r) => setTimeout(r, 600));
    expect(calledKeys).not.toContain('cust-0009');
    expect(await readRecords(probe, `${runId}-k`)).toHaveLength(0);
    expect(await queue.getJobState(id)).not.toBe('completed');
    paused = false;
    const deadline = Date.now() + 5_000;
    while ((await readRecords(probe, `${runId}-k`)).length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(await readRecords(probe, `${runId}-k`)).toHaveLength(1);
  }, 15_000);
});
