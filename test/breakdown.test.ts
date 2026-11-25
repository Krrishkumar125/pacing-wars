import { describe, expect, it } from 'vitest';
import { CONTROL_VALUE, VARIANT_VALUE, type Strategy } from '../src/experiment.js';
import { breakdownByLoad, peakLoad, perCustomerMeans } from '../src/report/breakdown.js';
import { buildCustomers, type Customer } from '../src/sim/customers.js';
import type { JobRecord } from '../src/worker/processor.js';

const customer = (id: string, jobs: Array<[atMs: number, tokens: number]>): Customer => ({
  id,
  tier: 'starter',
  limits: { rpm: 10, tpm: 1_000 },
  jobs: jobs.map(([atMs, tokens], seq) => ({ seq, atMs, promptTokens: tokens / 2, maxTokens: tokens / 2 })),
});

const rec = (customerId: string, strategy: Strategy, onTime: boolean): JobRecord => ({
  runId: 'r',
  jobId: `${customerId}-${Math.random()}`,
  customerId,
  strategy,
  ok: true,
  attempts: 1,
  rateLimited: 0,
  latencyMs: 1,
  onTime,
  finishedAt: 0,
});

describe('peakLoad', () => {
  it('uses the busiest 60 s window of tokens', () => {
    // 1,500 tokens inside one minute against a 1,000 TPM plan, then a quiet job much later.
    expect(
      peakLoad(
        customer('a', [
          [0, 500],
          [10_000, 500],
          [59_000, 500],
          [200_000, 100],
        ]),
      ),
    ).toBeCloseTo(1.5, 10);
  });

  it('uses requests when RPM is the tighter limit', () => {
    const jobs = Array.from({ length: 20 }, (_, i) => [i * 1_000, 10] as [number, number]);
    expect(peakLoad(customer('b', jobs))).toBeCloseTo(2, 10);
  });

  it('the seeded workload has customers on both sides of 1.0x', () => {
    const loads = buildCustomers(320, { seed: 42, spreadMs: 180_000 }).map(peakLoad);
    expect(loads.some((x) => x <= 1)).toBe(true);
    expect(loads.some((x) => x > 1.4)).toBe(true);
  });
});

describe('breakdownByLoad', () => {
  it('compares arms inside each load band, per customer', () => {
    const customers = [
      customer('small-a', [[0, 500]]),
      customer('small-b', [[0, 500]]),
      customer('big-a', [[0, 2_000]]),
      customer('big-b', [[0, 2_000]]),
    ];
    const records = [
      rec('small-a', CONTROL_VALUE, true),
      rec('small-b', VARIANT_VALUE, true),
      rec('big-a', CONTROL_VALUE, true),
      rec('big-a', CONTROL_VALUE, false),
      rec('big-b', VARIANT_VALUE, true),
    ];
    const [fits, , far] = breakdownByLoad(records, customers);
    expect(fits!.diffPoints).toBe(0);
    expect(fits!.arms[CONTROL_VALUE].customers).toBe(1);
    expect(far!.arms[CONTROL_VALUE].onTimeRate).toBe(0.5);
    expect(far!.arms[VARIANT_VALUE].onTimeRate).toBe(1);
    expect(far!.diffPoints).toBeCloseTo(50, 10);
  });
});

describe('perCustomerMeans', () => {
  it('averages per customer first, then splits by arm', () => {
    const out = perCustomerMeans(
      [rec('a', CONTROL_VALUE, true), rec('a', CONTROL_VALUE, false), rec('b', VARIANT_VALUE, true)],
      (r) => (r.onTime ? 1 : 0),
    );
    expect(out[CONTROL_VALUE]).toEqual([0.5]);
    expect(out[VARIANT_VALUE]).toEqual([1]);
  });
});
