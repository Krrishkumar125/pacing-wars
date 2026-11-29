/**
 * The numbers in the README come from results/<run>/. This test rebuilds each
 * committed run's summary from its job log and checks it matches what was
 * published: every job recorded once, same per arm numbers, same analysis.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CONTROL_VALUE, VARIANT_VALUE } from '../src/experiment.js';
import { analyze } from '../src/report/analysis.js';
import { summarizeRun } from '../src/report/stats.js';
import { buildCustomers } from '../src/sim/customers.js';
import type { JobRecord } from '../src/worker/processor.js';

const runs = existsSync('results')
  ? readdirSync('results').filter(
      (r) =>
        existsSync(join('results', r, 'records.jsonl')) &&
        // Only pages written by the current report, which saves the workload settings.
        'workload' in JSON.parse(readFileSync(join('results', r, 'summary.json'), 'utf8')),
    )
  : [];

describe.each(runs)('committed run %s', (run) => {
  const records = readFileSync(join('results', run, 'records.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as JobRecord);
  const saved = JSON.parse(readFileSync(join('results', run, 'summary.json'), 'utf8'));

  it('has every expected job exactly once', () => {
    expect(new Set(records.map((r) => r.jobId)).size).toBe(records.length);
    const customers = buildCustomers(saved.workload.customers, saved.workload);
    expect(records.length).toBe(customers.reduce((n: number, c) => n + c.jobs.length, 0));
    expect(records.length).toBe(saved.expectedJobs);
  });

  it('matches the published per arm summary and analysis', () => {
    const summary = summarizeRun(run, records);
    for (const arm of [CONTROL_VALUE, VARIANT_VALUE] as const) {
      expect(summary.arms[arm].onTimeRate).toBeCloseTo(saved.summary.arms[arm].onTimeRate, 12);
      expect(summary.arms[arm].rateLimitedPerJob).toBeCloseTo(saved.summary.arms[arm].rateLimitedPerJob, 12);
      expect(summary.arms[arm].failedJobs).toBe(saved.summary.arms[arm].failedJobs);
    }
    const analysis = analyze(records, buildCustomers(saved.workload.customers, saved.workload));
    expect(analysis.split).toEqual(saved.analysis.split);
    expect(analysis.onTime.welch!.low).toBeCloseTo(saved.analysis.onTime.welch.low, 12);
  });

  it('each customer kept one strategy for the whole run', () => {
    const seen = new Map<string, string>();
    for (const r of records) {
      expect(seen.get(r.customerId) ?? r.strategy).toBe(r.strategy);
      seen.set(r.customerId, r.strategy);
    }
  });
});
