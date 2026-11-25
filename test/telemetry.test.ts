import { describe, expect, it } from 'vitest';
import { CONTROL_VALUE, VARIANT_VALUE, type Strategy } from '../src/experiment.js';
import type { ExperimentGateway } from '../src/flagsmith/gateway.js';
import { LlmHttpError } from '../src/llm/client.js';
import type { CallStrategy } from '../src/strategies/types.js';
import { MemoryOutcomeStore } from '../src/worker/outcomeStore.js';
import { processLlmJob, type LlmJobData } from '../src/worker/processor.js';
import { MemoryTelemetry, parseTelemetry, telemetryField } from '../src/worker/telemetry.js';
import { fakeClock } from './helpers.js';

const gateway = (paused = false, strategy: Strategy = VARIANT_VALUE): ExperimentGateway => ({
  strategyFor: async () => strategy,
  isPaused: async () => paused,
  recordJob: () => undefined,
  close: async () => undefined,
});

/** Sends up to three times, swallowing 429s, like a tiny retry strategy. */
const retryThrice: CallStrategy = {
  name: 'retry3',
  async execute(call) {
    let rateLimited = 0;
    for (let i = 1; i <= 3; i++) {
      try {
        await call.send();
        return { ok: true, attempts: i, rateLimited };
      } catch (err) {
        if (!(err instanceof LlmHttpError)) throw err;
        rateLimited++;
      }
    }
    return { ok: false, attempts: 3, rateLimited };
  },
};

const job: LlmJobData = {
  runId: 'r1',
  customerId: 'cust-0001',
  seq: 0,
  promptTokens: 100,
  maxTokens: 50,
  enqueuedAt: 0,
};

describe('telemetry', () => {
  it('counts every provider answer per arm: 429s and the final ok', async () => {
    const telemetry = new MemoryTelemetry();
    let calls = 0;
    await processLlmJob('j1', job, {
      gateway: gateway(),
      outcomes: new MemoryOutcomeStore(),
      clock: fakeClock(5_000),
      telemetry,
      strategies: { [CONTROL_VALUE]: retryThrice, [VARIANT_VALUE]: retryThrice } as Record<Strategy, CallStrategy>,
      chat: async () => {
        if (++calls < 3) throw new LlmHttpError(429, {}, { message: 'slow down' });
        return { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }, headers: {} };
      },
    });
    expect(telemetry.points.map((p) => [p.strategy, p.outcome])).toEqual([
      [VARIANT_VALUE, '429'],
      [VARIANT_VALUE, '429'],
      [VARIANT_VALUE, 'ok'],
    ]);
    expect(telemetry.points.every((p) => p.runId === 'r1' && p.atMs === 5_000)).toBe(true);
  });

  it('counts a job held back by the kill switch as parked, with no provider call', async () => {
    const telemetry = new MemoryTelemetry();
    const res = await processLlmJob('j1', job, {
      gateway: gateway(true),
      outcomes: new MemoryOutcomeStore(),
      clock: fakeClock(0),
      telemetry,
      strategies: { [CONTROL_VALUE]: retryThrice, [VARIANT_VALUE]: retryThrice } as Record<Strategy, CallStrategy>,
      chat: async () => {
        throw new Error('must not be called');
      },
    });
    expect(res.status).toBe('paused');
    expect(telemetry.points).toEqual([{ runId: 'r1', strategy: 'none', outcome: 'parked', atMs: 0 }]);
  });

  it('round trips fields through the Redis hash format and skips junk', () => {
    const hash = {
      [telemetryField(2_500, CONTROL_VALUE, '429')]: '4',
      [telemetryField(1_999, VARIANT_VALUE, 'ok')]: '7',
      'not|a': '1',
      'x|y|ok': '2',
    };
    expect(parseTelemetry(hash)).toEqual([
      { second: 1, strategy: VARIANT_VALUE, outcome: 'ok', count: 7 },
      { second: 2, strategy: CONTROL_VALUE, outcome: '429', count: 4 },
    ]);
  });
});
