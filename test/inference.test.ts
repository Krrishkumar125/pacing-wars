import { describe, expect, it } from 'vitest';
import { bootstrap, erf, normalCdf, normalQuantile, sampleRatio, tQuantile, welch } from '../src/report/inference.js';

describe('distribution helpers', () => {
  it('normal quantile and cdf match textbook values', () => {
    expect(normalQuantile(0.975)).toBeCloseTo(1.959964, 5);
    expect(normalQuantile(0.01)).toBeCloseTo(-2.326348, 5);
    expect(normalCdf(1.959964)).toBeCloseTo(0.975, 6);
    expect(normalCdf(0)).toBeCloseTo(0.5, 7);
  });

  it('erf matches reference values on both sides of the switch at 3', () => {
    expect(erf(0)).toBe(0);
    expect(erf(0.5)).toBeCloseTo(0.5204998778, 9);
    expect(erf(-1)).toBeCloseTo(-0.8427007929, 9);
    expect(erf(2.9)).toBeCloseTo(0.9999589021, 9);
    expect(erf(3)).toBeCloseTo(0.9999779095, 9);
    expect(erf(3.5)).toBeCloseTo(0.9999992569, 9);
    expect(erf(6)).toBe(1);
  });

  it('t quantile matches t tables', () => {
    expect(tQuantile(0.975, 10)).toBeCloseTo(2.228, 2);
    expect(tQuantile(0.975, 30)).toBeCloseTo(2.042, 3);
    expect(tQuantile(0.975, 1000)).toBeCloseTo(1.962, 3);
  });
});

describe('welch', () => {
  it('matches a hand computed example', () => {
    // means 2 and 5, variances 1 and 2.25, n = 3 and 3
    const r = welch([1, 2, 3], [3.5, 5, 6.5])!;
    expect(r.diff).toBeCloseTo(3, 10);
    expect(r.se).toBeCloseTo(Math.sqrt(1 / 3 + 2.25 / 3), 10);
    expect(r.df).toBeCloseTo(3.4845, 3);
    expect(r.low).toBeLessThan(3);
    expect(r.high).toBeGreaterThan(3);
    expect(r.probVariantHigher).toBeGreaterThan(0.99);
  });

  it('needs two values per arm', () => {
    expect(welch([1], [1, 2])).toBeUndefined();
  });

  it('an interval that straddles zero when the arms are the same', () => {
    const a = [0.8, 0.9, 1, 0.7, 0.85, 0.95];
    const r = welch(a, [...a])!;
    expect(r.diff).toBe(0);
    expect(r.low).toBeLessThan(0);
    expect(r.high).toBeGreaterThan(0);
    expect(r.probVariantHigher).toBeCloseTo(0.5, 5);
  });
});

describe('bootstrap', () => {
  it('is reproducible for a seed and brackets the observed difference', () => {
    const control = Array.from({ length: 80 }, (_, i) => 0.7 + (i % 10) / 50);
    const variant = Array.from({ length: 80 }, (_, i) => 0.85 + (i % 10) / 50);
    const a = bootstrap(control, variant, { seed: 9 })!;
    const b = bootstrap(control, variant, { seed: 9 })!;
    expect(a).toEqual(b);
    expect(a.diff).toBeCloseTo(0.15, 10);
    expect(a.low).toBeGreaterThan(0.1);
    expect(a.high).toBeLessThan(0.2);
  });

  it('agrees with Welch on a large sample', () => {
    const control = Array.from({ length: 200 }, (_, i) => Math.sin(i) * 0.1 + 0.8);
    const variant = Array.from({ length: 200 }, (_, i) => Math.cos(i) * 0.1 + 0.9);
    const w = welch(control, variant)!;
    const bs = bootstrap(control, variant, { seed: 3, iterations: 6000 })!;
    expect(Math.abs(bs.low - w.low)).toBeLessThan(0.01);
    expect(Math.abs(bs.high - w.high)).toBeLessThan(0.01);
  });
});

describe('sampleRatio', () => {
  it('a 160/160 split is fine', () => {
    expect(sampleRatio(160, 160)).toMatchObject({ chiSquare: 0, mismatch: false });
    expect(sampleRatio(160, 160).pValue).toBeCloseTo(1, 6);
  });

  it('a 150/170 split is normal noise (chi square 1.25, p about 0.26)', () => {
    const r = sampleRatio(150, 170);
    expect(r.chiSquare).toBeCloseTo(1.25, 6);
    expect(r.pValue).toBeCloseTo(0.2636, 3);
    expect(r.mismatch).toBe(false);
  });

  it('a 100/220 split is flagged', () => {
    expect(sampleRatio(100, 220).mismatch).toBe(true);
  });
});
