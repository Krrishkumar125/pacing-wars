import { describe, expect, it } from 'vitest';
import { TIERS, buildCustomers, customerId, limitsForKey } from '../src/sim/customers.js';

describe('simulated customers', () => {
  const opts = { seed: 42, spreadMs: 180_000 };

  it('is deterministic for a seed', () => {
    expect(buildCustomers(50, opts)).toEqual(buildCustomers(50, opts));
    expect(buildCustomers(50, { ...opts, seed: 43 })).not.toEqual(buildCustomers(50, opts));
  });

  it('gives the provider and the traffic generator the same plan for every customer', () => {
    for (const c of buildCustomers(320, opts)) expect(limitsForKey(c.id, 42)).toEqual(c.limits);
    expect(limitsForKey('someone-else', 42)).toBeUndefined();
  });

  it('builds 300+ customers with every tier and jobs inside the spread window', () => {
    const cs = buildCustomers(320, opts);
    expect(new Set(cs.map((c) => c.tier))).toEqual(new Set(Object.keys(TIERS)));
    for (const c of cs) {
      expect(c.jobs.length).toBeGreaterThanOrEqual(2);
      for (const j of c.jobs) {
        expect(j.atMs).toBeGreaterThanOrEqual(0);
        expect(j.atMs).toBeLessThan(opts.spreadMs + 5_000);
        expect(j.promptTokens + j.maxTokens).toBeLessThan(c.limits.tpm);
      }
    }
  });

  it('pads ids so they sort', () => {
    expect(customerId(7)).toBe('cust-0007');
  });
});
