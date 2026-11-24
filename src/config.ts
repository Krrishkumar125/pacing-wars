import { envNumber, envString } from './lib/env.js';

export const QUEUE_NAME = 'llm-jobs';

export function loadConfig() {
  return {
    redisUrl: envString('REDIS_URL', 'redis://127.0.0.1:6379'),
    fakeLlmUrl: envString('FAKE_LLM_URL', 'http://127.0.0.1:4010'),
    seed: envNumber('SIM_SEED', 42),
    flagsmith: {
      apiUrl: envString('FLAGSMITH_API_URL', 'http://localhost:8000/api/v1/'),
      // Self-hosted with the "Flagsmith database" warehouse: events go to the API itself.
      eventsApiUrl: process.env.FLAGSMITH_EVENTS_URL || undefined,
      serverKey: () => envString('FLAGSMITH_SERVER_KEY'),
    },
    worker: {
      concurrency: envNumber('WORKER_CONCURRENCY', 2000),
      /** Fraction of the plan's limits the pacer allows itself (headroom for estimate errors). */
      pacerHeadroom: envNumber('PACER_HEADROOM', 0.95),
      pausedRecheckMs: envNumber('KILL_SWITCH_RECHECK_MS', 5000),
    },
    sim: {
      customers: envNumber('SIM_CUSTOMERS', 320),
      spreadMs: envNumber('SIM_SPREAD_MS', 180_000),
    },
  };
}

export type Config = ReturnType<typeof loadConfig>;

/** Default events URL for self-hosting: the API URL with the trailing v1/ removed. */
export const eventsUrlFor = (apiUrl: string): string => apiUrl.replace(/v1\/?$/, '');
