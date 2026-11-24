import { describe, expect, it } from 'vitest';
import { CONTROL_VALUE, VARIANT_KEY, VARIANT_VALUE } from '../src/experiment.js';
import type { MetricResult } from '../src/report/flagsmithResults.js';
import { parseResults } from '../src/report/flagsmithResults.js';
import { explain, renderHtml, verdict } from '../src/report/render.js';
import type { ArmSummary, RunSummary } from '../src/report/stats.js';

const metric = (id: number, chance: number, ciLow = -0.1): MetricResult => ({
  metric_id: id,
  variants: { control: { n: 150, sum: 75, sum_squares: 40 }, [VARIANT_KEY]: { n: 150, sum: 100, sum_squares: 70 } },
  inference: { [VARIANT_KEY]: { lift: 0.2, ci_low: ciLow, ci_high: 0.4, chance_to_win: chance } },
});

const arm = (strategy: ArmSummary['strategy'], onTimeRate: number): ArmSummary => ({
  strategy,
  customers: 160,
  jobs: 4000,
  failedJobs: 3,
  onTimeRate,
  pooledOnTimeRate: onTimeRate,
  rateLimitedPerJob: 0.5,
  pooledRateLimitedPerJob: 0.5,
  providerRequests: 5000,
  latencyP50s: 1.2,
  latencyP95s: 70,
});

const summary: RunSummary = {
  runId: 'r1',
  jobs: 8000,
  arms: { [CONTROL_VALUE]: arm(CONTROL_VALUE, 0.7), [VARIANT_VALUE]: arm(VARIANT_VALUE, 0.8) },
  onTimeDiffPoints: 10,
};

describe('verdict', () => {
  it('ships only on a clear primary win with the guardrail intact', () => {
    expect(verdict(metric(1, 0.97), metric(2, 0.9))).toBe('variant_wins');
    expect(verdict(metric(1, 0.97), metric(2, 0.01, 0.05))).toBe('unclear'); // 429s clearly up
    expect(verdict(metric(1, 0.6))).toBe('unclear');
    expect(verdict(metric(1, 0.02))).toBe('control_wins');
    expect(verdict(undefined)).toBe('not_enough_data');
  });
});

describe('results page', () => {
  const input = {
    summary,
    expectedJobs: 8000,
    flagsmith: { metrics: [metric(1, 0.6)], srm_p_value: null },
    metricIds: { onTime: 1, rateLimited: 2, latency: 3 },
    generatedAt: new Date('2026-11-28T10:00:00Z'),
  };

  it('says "no clear winner" when the chance to win is below the bar', () => {
    expect(explain(input).join(' ')).toContain('no clear winner yet');
  });

  it('never claims a flat 100% chance', () => {
    const sure = { ...input, flagsmith: { metrics: [metric(1, 1)], srm_p_value: null } };
    const html = renderHtml(sure);
    expect(html).toContain('over 99.9%');
    expect(html).not.toContain('>100.0%<');
  });

  it('uses no em or en dashes anywhere', () => {
    expect(renderHtml(input)).not.toMatch(/[\u2013\u2014]/);
  });

  it('warns when the run is incomplete', () => {
    expect(renderHtml({ ...input, expectedJobs: 9000 })).toContain('Only 8000 of 9000 jobs');
  });

  it('parses the Flagsmith results response and tolerates "not computed yet"', () => {
    expect(parseResults({ results: null })).toBeUndefined();
    expect(parseResults({ results: { payload: { metrics: [], srm_p_value: null } } })?.metrics).toEqual([]);
  });
});
