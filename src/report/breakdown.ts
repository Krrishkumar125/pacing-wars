/**
 * Where does the difference come from? Splits customers by how hard their
 * busiest minute pushes against their own rate limit, then compares the arms
 * inside each group. The hypothesis predicts no gap when a burst fits in one
 * minute of budget and a growing gap above that.
 */
import { CONTROL_VALUE, VARIANT_VALUE, type Strategy } from '../experiment.js';
import type { Customer } from '../sim/customers.js';
import type { JobRecord } from '../worker/processor.js';

const WINDOW_MS = 60_000;

/**
 * Peak load: the most demanding 60 second window of a customer's jobs, as a
 * multiple of its plan (whichever of tokens or requests per minute is tighter).
 * 1.0 means the busiest minute uses exactly one minute of budget.
 */
export function peakLoad(c: Customer): number {
  let peak = 0;
  const jobs = c.jobs;
  let j = 0;
  let tokens = 0;
  for (let i = 0; i < jobs.length; i++) {
    while (j < jobs.length && jobs[j]!.atMs < jobs[i]!.atMs + WINDOW_MS) {
      tokens += jobs[j]!.promptTokens + jobs[j]!.maxTokens;
      j++;
    }
    const requests = j - i;
    peak = Math.max(peak, tokens / c.limits.tpm, requests / c.limits.rpm);
    tokens -= jobs[i]!.promptTokens + jobs[i]!.maxTokens;
  }
  return peak;
}

export interface LoadBand {
  label: string;
  min: number;
  max: number;
}

export const LOAD_BANDS: LoadBand[] = [
  { label: 'Burst fits in a minute (up to 1.0x)', min: 0, max: 1 },
  { label: 'A little over (1.0x to 1.4x)', min: 1, max: 1.4 },
  { label: 'Far over (above 1.4x)', min: 1.4, max: Infinity },
];

export interface BandRow {
  band: LoadBand;
  arms: Record<Strategy, { customers: number; onTimeRate: number }>;
  /** variant minus control, in points */
  diffPoints: number;
}

export function breakdownByLoad(records: JobRecord[], customers: Customer[], bands = LOAD_BANDS): BandRow[] {
  const load = new Map(customers.map((c) => [c.id, peakLoad(c)]));
  const perCustomer = new Map<string, { strategy: Strategy; done: number; onTime: number }>();
  for (const r of records) {
    const p = perCustomer.get(r.customerId) ?? { strategy: r.strategy, done: 0, onTime: 0 };
    p.done++;
    if (r.onTime) p.onTime++;
    perCustomer.set(r.customerId, p);
  }
  return bands.map((band) => {
    const arm = (s: Strategy) => {
      const rates = [...perCustomer.entries()]
        .filter(([id, p]) => p.strategy === s && inBand(load.get(id), band))
        .map(([, p]) => p.onTime / p.done);
      return {
        customers: rates.length,
        onTimeRate: rates.length ? rates.reduce((a, b) => a + b, 0) / rates.length : NaN,
      };
    };
    const arms = { [CONTROL_VALUE]: arm(CONTROL_VALUE), [VARIANT_VALUE]: arm(VARIANT_VALUE) } as BandRow['arms'];
    return { band, arms, diffPoints: (arms[VARIANT_VALUE].onTimeRate - arms[CONTROL_VALUE].onTimeRate) * 100 };
  });
}

const inBand = (x: number | undefined, b: LoadBand) => x !== undefined && x > b.min && x <= b.max;

/** One value per customer for a per-job metric, split by arm. The unit Flagsmith uses for a Mean metric. */
export function perCustomerMeans(records: JobRecord[], value: (r: JobRecord) => number): Record<Strategy, number[]> {
  const acc = new Map<string, { strategy: Strategy; sum: number; n: number }>();
  for (const r of records) {
    const a = acc.get(r.customerId) ?? { strategy: r.strategy, sum: 0, n: 0 };
    a.sum += value(r);
    a.n++;
    acc.set(r.customerId, a);
  }
  const out = { [CONTROL_VALUE]: [] as number[], [VARIANT_VALUE]: [] as number[] } as Record<Strategy, number[]>;
  for (const a of acc.values()) out[a.strategy].push(a.sum / a.n);
  return out;
}
