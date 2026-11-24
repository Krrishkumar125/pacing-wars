import { describe, expect, it } from 'vitest';
import { CONTROL_VALUE, VARIANT_VALUE, type Strategy } from '../src/experiment.js';
import type { ExperimentGateway, JobMetrics } from '../src/flagsmith/gateway.js';
import type { CallStrategy, StrategyOutcome } from '../src/strategies/types.js';
import { MemoryOutcomeStore } from '../src/worker/outcomeStore.js';
import { processLlmJob, type LlmJobData } from '../src/worker/processor.js';
import { fakeClock } from './helpers.js';

class FakeGateway implements ExperimentGateway {
  paused = false;
  assigned: Record<string, Strategy> = {};
  events: JobMetrics[] = [];
  async strategyFor(id: string) {
    return this.assigned[id] ?? CONTROL_VALUE;
  }
  async isPaused() {
    return this.paused;
  }
  recordJob(m: JobMetrics) {
    this.events.push(m);
  }
  async close() {}
}

const fixed = (outcome: StrategyOutcome, spendMs: number, clock: ReturnType<typeof fakeClock>): CallStrategy => ({
  name: 'fixed',
  async execute(call) {
    await call.send();
    clock.advance(spendMs);
    return outcome;
  },
});

function setup(spendMs: number, outcome: StrategyOutcome = { ok: true, attempts: 1, rateLimited: 0 }) {
  const clock = fakeClock(0);
  const gateway = new FakeGateway();
  const outcomes = new MemoryOutcomeStore();
  const sent: string[] = [];
  const deps = {
    gateway,
    outcomes,
    clock,
    chat: async (r: { apiKey: string }) => {
      sent.push(r.apiKey);
      return { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }, headers: {} };
    },
    strategies: {
      [CONTROL_VALUE]: fixed(outcome, spendMs, clock),
      [VARIANT_VALUE]: fixed(outcome, spendMs, clock),
    } as Record<Strategy, CallStrategy>,
  };
  return { clock, gateway, outcomes, deps, sent };
}

const job = (over: Partial<LlmJobData> = {}): LlmJobData => ({
  runId: 'r1',
  customerId: 'cust-0001',
  seq: 0,
  promptTokens: 200,
  maxTokens: 100,
  enqueuedAt: 0,
  ...over,
});

describe('processLlmJob', () => {
  it('records an on-time job as 1 and sends the call with the customer key', async () => {
    const { deps, gateway, outcomes, sent } = setup(59_000);
    const res = await processLlmJob('j1', job(), deps);
    expect(res.status).toBe('done');
    expect(sent).toEqual(['cust-0001']);
    expect(gateway.events).toEqual([{ customerId: 'cust-0001', onTime: true, rateLimited: 0, latencyMs: 59_000 }]);
    expect(outcomes.records[0]).toMatchObject({ strategy: CONTROL_VALUE, onTime: true, ok: true });
  });

  it('counts queue wait: a job enqueued 50 s ago that takes 11 s is late (0)', async () => {
    const { deps, gateway, clock } = setup(11_000);
    clock.advance(50_000);
    await processLlmJob('j1', job({ enqueuedAt: 0 }), deps);
    expect(gateway.events[0]!.onTime).toBe(false);
  });

  it('records a failed job as not on time, with its 429 count', async () => {
    const { deps, gateway } = setup(1_000, { ok: false, attempts: 10, rateLimited: 10, error: 'gave up' });
    await processLlmJob('j1', job(), deps);
    expect(gateway.events[0]).toMatchObject({ onTime: false, rateLimited: 10 });
  });

  it('uses the strategy the flag assigns to the customer', async () => {
    const { deps, gateway, outcomes } = setup(10);
    gateway.assigned['cust-0002'] = VARIANT_VALUE;
    await processLlmJob('j2', job({ customerId: 'cust-0002' }), deps);
    expect(outcomes.records[0]!.strategy).toBe(VARIANT_VALUE);
  });

  it('kill switch: does not call the provider and records nothing', async () => {
    const { deps, gateway, sent } = setup(10);
    gateway.paused = true;
    expect(await processLlmJob('j1', job(), deps)).toEqual({ status: 'paused' });
    expect(sent).toEqual([]);
    expect(gateway.events).toEqual([]);
  });

  it('kill switch turned on mid job: the next provider call is not sent and the job is parked', async () => {
    const { deps, gateway, sent } = setup(10);
    let checks = 0;
    gateway.isPaused = async () => checks++ > 0; // off at the start, on before the first call
    expect(await processLlmJob('j1', job(), deps)).toEqual({ status: 'paused' });
    expect(sent).toEqual([]);
    expect(gateway.events).toEqual([]);
  });

  it('records each job id once, even if a stalled job is processed again', async () => {
    const { deps, gateway } = setup(10);
    await processLlmJob('j1', job(), deps);
    expect((await processLlmJob('j1', job(), deps)).status).toBe('duplicate');
    expect(gateway.events).toHaveLength(1);
  });
});
