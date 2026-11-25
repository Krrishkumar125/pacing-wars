/**
 * Worker process. Run as many as you like; they share the queue, the pacing
 * budgets (Redis) and the run log (Redis).
 */
import { Redis } from 'ioredis';
import { createPacer, type Pacer } from 'llm-pacer';
import { eventsUrlFor, loadConfig } from '../config.js';
import { CONTROL_VALUE, VARIANT_VALUE } from '../experiment.js';
import { FlagsmithGateway } from '../flagsmith/gateway.js';
import { realClock } from '../lib/clock.js';
import { createChatClient } from '../llm/client.js';
import { limitsForKey } from '../sim/customers.js';
import { FullJitterRetry } from '../strategies/fullJitterRetry.js';
import { TokenPacing } from '../strategies/tokenPacing.js';
import { SlotGauge, createLlmWorker } from './createWorker.js';
import { RedisOutcomeStore } from './outcomeStore.js';
import { RedisTelemetry } from './telemetry.js';

const cfg = loadConfig();
const connection = new Redis(cfg.redisUrl, { maxRetriesPerRequest: null });
const redis = new Redis(cfg.redisUrl);

const gateway = new FlagsmithGateway({
  serverKey: cfg.flagsmith.serverKey(),
  apiUrl: cfg.flagsmith.apiUrl,
  eventsApiUrl: cfg.flagsmith.eventsApiUrl ?? eventsUrlFor(cfg.flagsmith.apiUrl),
});

const pacers = new Map<string, Pacer>();
const pacerFor =
  (runId: string) =>
  (customerId: string): Pacer => {
    const name = `${runId}:${customerId}`;
    let pacer = pacers.get(name);
    if (!pacer) {
      // The client knows its own plan, as you would from your provider dashboard.
      const plan = limitsForKey(customerId, cfg.seed);
      if (!plan) throw new Error(`unknown customer ${customerId}`);
      pacer = createPacer({
        name,
        redis,
        limits: {
          rpm: Math.floor(plan.rpm * cfg.worker.pacerHeadroom),
          tpm: Math.floor(plan.tpm * cfg.worker.pacerHeadroom),
        },
      });
      pacers.set(name, pacer);
    }
    return pacer;
  };

const jitter = new FullJitterRetry();
const slots = new SlotGauge();
const worker = createLlmWorker({
  slots,
  connection,
  concurrency: cfg.worker.concurrency,
  pausedRecheckMs: cfg.worker.pausedRecheckMs,
  strategiesFor: (runId) => ({
    [CONTROL_VALUE]: jitter,
    [VARIANT_VALUE]: new TokenPacing({ pacerFor: pacerFor(runId) }),
  }),
  deps: {
    gateway,
    chat: createChatClient(cfg.fakeLlmUrl),
    outcomes: new RedisOutcomeStore(redis),
    telemetry: new RedisTelemetry(redis),
    clock: realClock,
  },
});

worker.on('failed', (job, err) => {
  if (err.name !== 'DelayedError') console.error(`job ${job?.id} failed: ${err.message}`);
});
console.log(`worker up: concurrency=${cfg.worker.concurrency}`);

// Both strategies hold a slot while they wait. If the peak ever reaches the
// concurrency, the pool (not the strategy) was slowing jobs down.
let lastLogged = '';
const slotLog = setInterval(() => {
  const line = `slots in use: ${slots.inUse}, peak ${slots.peak} of ${cfg.worker.concurrency}`;
  if (line !== lastLogged) console.log(line);
  lastLogged = line;
}, 10_000);

const shutdown = async () => {
  clearInterval(slotLog);
  await worker.close();
  await gateway.close();
  await Promise.all([connection.quit(), redis.quit()]);
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
