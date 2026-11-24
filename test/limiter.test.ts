import { describe, expect, it } from 'vitest';
import { KeyLimiter } from '../src/fake-llm/limiter.js';

describe('KeyLimiter', () => {
  it('admits within both limits and reports OpenAI-style headers', () => {
    const l = new KeyLimiter({ rpm: 10, tpm: 1_000 }, 0);
    const a = l.admit(400, 0);
    expect(a.ok).toBe(true);
    expect(a.headers['x-ratelimit-remaining-requests']).toBe('9');
    expect(a.headers['x-ratelimit-remaining-tokens']).toBe('600');
  });

  it('rejects on tokens with the wait until they refill', () => {
    const l = new KeyLimiter({ rpm: 100, tpm: 1_000 }, 0);
    expect(l.admit(800, 0).ok).toBe(true);
    const r = l.admit(500, 0);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe('tpm');
      expect(r.retryAfterMs).toBe(18_000); // 300 tokens at 1000 per 60 s
    }
  });

  it('counts rejected requests against RPM by default (OpenAI behaviour)', () => {
    const l = new KeyLimiter({ rpm: 2, tpm: 1_000 }, 0);
    expect(l.admit(900, 0).ok).toBe(true); // 1 request left, 100 tokens left
    expect(l.admit(900, 0).ok).toBe(false); // rejected on tokens, still costs the last request
    const r = l.admit(10, 0);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('rpm');
  });

  it('can be told not to count rejected requests', () => {
    const l = new KeyLimiter({ rpm: 2, tpm: 1_000 }, 0, { countRejectedRequests: false });
    l.admit(900, 0);
    l.admit(900, 0);
    expect(l.admit(10, 0).ok).toBe(true);
  });

  it('refuses a request larger than the whole token limit', () => {
    const r = new KeyLimiter({ rpm: 10, tpm: 100 }, 0).admit(101, 0);
    expect(r.ok === false && r.reason).toBe('too_large');
  });
});
