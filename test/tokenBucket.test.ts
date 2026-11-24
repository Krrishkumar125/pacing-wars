import { describe, expect, it } from 'vitest';
import { TokenBucket } from '../src/fake-llm/tokenBucket.js';

describe('TokenBucket', () => {
  it('starts full and refills evenly over the window', () => {
    const b = new TokenBucket(60, 60_000, 0);
    b.take(60, 0);
    expect(b.available(0)).toBe(0);
    expect(b.available(30_000)).toBeCloseTo(30);
    expect(b.available(120_000)).toBe(60); // never above capacity
  });

  it('reports the exact wait for an amount', () => {
    const b = new TokenBucket(100, 1_000, 0);
    b.take(100, 0);
    expect(b.waitFor(50, 0)).toBe(500);
    expect(b.waitFor(50, 500)).toBe(0);
  });

  it('caps penalty debt at one window', () => {
    const b = new TokenBucket(10, 1_000, 0);
    for (let i = 0; i < 100; i++) b.charge(1, 0);
    expect(b.available(0)).toBe(-10);
    expect(b.waitFor(1, 0)).toBe(1_100);
  });

  it('rejects nonsense sizes', () => {
    expect(() => new TokenBucket(0, 1000, 0)).toThrow();
  });
});
