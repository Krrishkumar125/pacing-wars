/**
 * Simulated customers. Each customer is an identity in Flagsmith and has its
 * own API key and rate limit at the fake LLM provider, the way tenants of an
 * LLM product each hold their own provider quota. Because limits are per
 * customer, one arm's 429 storm cannot slow the other arm down: the A/B
 * comparison stays clean.
 *
 * Everything is derived from (seed, index), so the provider and the traffic
 * generator agree on every customer's plan without sharing state.
 */
import type { PlanLimits } from '../fake-llm/limiter.js';
import { deriveSeed, intBetween, mulberry32, pickWeighted } from '../lib/random.js';

export type Tier = 'starter' | 'growth' | 'scale';

export const TIERS: Record<Tier, PlanLimits> = {
  starter: { rpm: 20, tpm: 6_000 },
  growth: { rpm: 40, tpm: 12_000 },
  scale: { rpm: 60, tpm: 24_000 },
};

const TIER_WEIGHTS = [
  ['starter', 0.5],
  ['growth', 0.35],
  ['scale', 0.15],
] as const;

export interface JobSpec {
  /** Sequence number within the customer, used for idempotent job ids. */
  seq: number;
  /** When to enqueue, ms after the run starts. */
  atMs: number;
  promptTokens: number;
  maxTokens: number;
}

export interface Customer {
  id: string;
  tier: Tier;
  limits: PlanLimits;
  jobs: JobSpec[];
}

export interface WorkloadOptions {
  seed: number;
  /** Bursts start somewhere in [0, spreadMs). */
  spreadMs: number;
}

export const customerId = (index: number): string => `cust-${String(index).padStart(4, '0')}`;

export function tierOf(id: string, seed: number): Tier {
  return pickWeighted(mulberry32(deriveSeed(seed, `tier:${id}`)), TIER_WEIGHTS);
}

export function buildCustomer(index: number, opts: WorkloadOptions): Customer {
  const id = customerId(index);
  const tier = tierOf(id, opts.seed);
  const limits = TIERS[tier];
  const rng = mulberry32(deriveSeed(opts.seed, `jobs:${id}`));

  const avgJobTokens = 375 + 200; // mean prompt + mean max_tokens below
  const jobsPerWindow = limits.tpm / avgJobTokens;
  const bursts = rng() < 0.5 ? 1 : 2;
  const jobs: JobSpec[] = [];
  let seq = 0;
  for (let b = 0; b < bursts; b++) {
    // Burst size relative to what the plan allows per minute: 0.3x to 1.8x.
    // Below 1x the burst fits and both strategies should do well; above 1x it
    // cannot all finish inside 60 s at the provider's rate, whatever the client does.
    const factor = 0.3 + rng() * 1.5;
    const size = Math.max(2, Math.round(jobsPerWindow * factor));
    const start = Math.floor(rng() * opts.spreadMs);
    const rampMs = intBetween(rng, 0, 5_000);
    for (let j = 0; j < size; j++) {
      jobs.push({
        seq: seq++,
        atMs: start + Math.floor((j / size) * rampMs),
        promptTokens: intBetween(rng, 150, 600),
        maxTokens: intBetween(rng, 100, 300),
      });
    }
  }
  jobs.sort((x, y) => x.atMs - y.atMs);
  return { id, tier, limits, jobs };
}

export function buildCustomers(count: number, opts: WorkloadOptions): Customer[] {
  return Array.from({ length: count }, (_, i) => buildCustomer(i, opts));
}

/** Provider-side lookup: API key "cust-0042" maps to that customer's plan. */
export function limitsForKey(apiKey: string, seed: number): PlanLimits | undefined {
  if (!/^cust-\d{4}$/.test(apiKey)) return undefined;
  return TIERS[tierOf(apiKey, seed)];
}
