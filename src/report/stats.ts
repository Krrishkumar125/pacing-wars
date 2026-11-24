/**
 * Local summary of a run, computed from the per-job run log. It mirrors how
 * Flagsmith aggregates a Mean metric (first per customer, then across
 * customers), so the two can be checked against each other.
 */
import { CONTROL_VALUE, VARIANT_VALUE, type Strategy } from '../experiment.js';
import type { JobRecord } from '../worker/processor.js';

export interface ArmSummary {
  strategy: Strategy;
  customers: number;
  jobs: number;
  failedJobs: number;
  /** Mean over customers of each customer's on-time rate. Same unit as the Flagsmith metric. */
  onTimeRate: number;
  /** On-time jobs / all jobs. */
  pooledOnTimeRate: number;
  /** Mean over customers of each customer's mean 429s per job. */
  rateLimitedPerJob: number;
  pooledRateLimitedPerJob: number;
  providerRequests: number;
  latencyP50s: number;
  latencyP95s: number;
}

export interface RunSummary {
  runId: string;
  jobs: number;
  arms: Record<Strategy, ArmSummary>;
  /** variant minus control, in percentage points of on-time rate. */
  onTimeDiffPoints: number;
}

export function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

export function summarizeArm(strategy: Strategy, records: JobRecord[]): ArmSummary {
  const byCustomer = new Map<string, JobRecord[]>();
  for (const r of records) {
    const list = byCustomer.get(r.customerId) ?? [];
    list.push(r);
    byCustomer.set(r.customerId, list);
  }
  const perCustomer = [...byCustomer.values()];
  const latencies = records.map((r) => r.latencyMs / 1000).sort((a, b) => a - b);
  return {
    strategy,
    customers: byCustomer.size,
    jobs: records.length,
    failedJobs: records.filter((r) => !r.ok).length,
    onTimeRate: mean(perCustomer.map((rs) => mean(rs.map((r) => (r.onTime ? 1 : 0))))),
    pooledOnTimeRate: mean(records.map((r) => (r.onTime ? 1 : 0))),
    rateLimitedPerJob: mean(perCustomer.map((rs) => mean(rs.map((r) => r.rateLimited)))),
    pooledRateLimitedPerJob: mean(records.map((r) => r.rateLimited)),
    providerRequests: records.reduce((n, r) => n + r.attempts, 0),
    latencyP50s: quantile(latencies, 0.5),
    latencyP95s: quantile(latencies, 0.95),
  };
}

export function summarizeRun(runId: string, records: JobRecord[]): RunSummary {
  const control = summarizeArm(
    CONTROL_VALUE,
    records.filter((r) => r.strategy === CONTROL_VALUE),
  );
  const variant = summarizeArm(
    VARIANT_VALUE,
    records.filter((r) => r.strategy === VARIANT_VALUE),
  );
  return {
    runId,
    jobs: records.length,
    arms: { [CONTROL_VALUE]: control, [VARIANT_VALUE]: variant } as Record<Strategy, ArmSummary>,
    onTimeDiffPoints: (variant.onTimeRate - control.onTimeRate) * 100,
  };
}
