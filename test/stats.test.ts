import { describe, expect, it } from 'vitest';
import { CONTROL_VALUE, VARIANT_VALUE } from '../src/experiment.js';
import { quantile, summarizeRun } from '../src/report/stats.js';
import type { JobRecord } from '../src/worker/processor.js';

const rec = (customerId: string, strategy: JobRecord['strategy'], onTime: boolean, rateLimited = 0): JobRecord => ({
  runId: 'r',
  jobId: `${customerId}-${Math.random()}`,
  customerId,
  strategy,
  ok: true,
  attempts: 1 + rateLimited,
  rateLimited,
  latencyMs: onTime ? 1_000 : 90_000,
  onTime,
  finishedAt: 0,
});

describe('summarizeRun', () => {
  it('averages per customer first, like a Flagsmith Mean metric', () => {
    const records = [
      // customer a: 1 of 1 on time; customer b: 1 of 3 on time
      rec('a', CONTROL_VALUE, true),
      rec('b', CONTROL_VALUE, true),
      rec('b', CONTROL_VALUE, false, 4),
      rec('b', CONTROL_VALUE, false, 2),
      rec('c', VARIANT_VALUE, true),
    ];
    const s = summarizeRun('r', records);
    const control = s.arms[CONTROL_VALUE];
    expect(control.onTimeRate).toBeCloseTo((1 + 1 / 3) / 2);
    expect(control.pooledOnTimeRate).toBeCloseTo(2 / 4);
    expect(control.rateLimitedPerJob).toBeCloseTo((0 + 2) / 2);
    expect(control.providerRequests).toBe(4 + 6);
    expect(s.arms[VARIANT_VALUE].customers).toBe(1);
    expect(s.onTimeDiffPoints).toBeCloseTo((1 - 2 / 3) * 100);
  });

  it('interpolates quantiles', () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(quantile([], 0.5)).toBeNaN();
  });
});
