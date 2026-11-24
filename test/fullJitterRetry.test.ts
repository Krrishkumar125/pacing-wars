import { describe, expect, it } from 'vitest';
import { LlmHttpError } from '../src/llm/client.js';
import { FullJitterRetry, fullJitterDelay, retryAfterMs } from '../src/strategies/fullJitterRetry.js';
import { KillSwitchError } from '../src/strategies/types.js';
import { fakeClock } from './helpers.js';

const ok = { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }, headers: {} };
const tooMany = (headers: Record<string, string> = {}) => new LlmHttpError(429, headers, { type: 'rate_limit_error' });

function sender(failures: Array<Error | null>) {
  let i = 0;
  return async () => {
    const f = failures[i++];
    if (f) throw f;
    return ok;
  };
}

describe('full jitter delay', () => {
  it('is uniform in [0, min(cap, base * 2^attempt))', () => {
    expect(fullJitterDelay(0, 500, 30_000, () => 0.999)).toBe(499);
    expect(fullJitterDelay(3, 500, 30_000, () => 0.5)).toBe(2_000);
    expect(fullJitterDelay(10, 500, 30_000, () => 0.5)).toBe(15_000);
    expect(fullJitterDelay(4, 500, 30_000, () => 0)).toBe(0);
  });

  it('reads retry-after-ms before retry-after seconds', () => {
    expect(retryAfterMs({ 'retry-after-ms': '250', 'retry-after': '9' })).toBe(250);
    expect(retryAfterMs({ 'retry-after': '2' })).toBe(2_000);
    expect(retryAfterMs({})).toBeUndefined();
  });
});

describe('FullJitterRetry', () => {
  it('retries 429s, counts them, and waits at least retry-after', async () => {
    const clock = fakeClock();
    const s = new FullJitterRetry({ clock, random: () => 0, baseMs: 100 });
    const out = await s.execute({
      customerId: 'c',
      chargedTokens: 10,
      send: sender([tooMany({ 'retry-after-ms': '700' }), tooMany(), null]),
    });
    expect(out).toEqual({ ok: true, attempts: 3, rateLimited: 2 });
    expect(clock.sleeps).toEqual([700, 0]);
  });

  it('gives up after maxAttempts', async () => {
    const s = new FullJitterRetry({ clock: fakeClock(), maxAttempts: 3 });
    const out = await s.execute({ customerId: 'c', chargedTokens: 1, send: sender([tooMany(), tooMany(), tooMany()]) });
    expect(out.ok).toBe(false);
    expect(out.rateLimited).toBe(3);
    expect(out.attempts).toBe(3);
  });

  it('stops when the next wait would pass the total time budget', async () => {
    const clock = fakeClock();
    const s = new FullJitterRetry({ clock, random: () => 0, maxTotalMs: 1_000 });
    const out = await s.execute({
      customerId: 'c',
      chargedTokens: 1,
      send: sender([tooMany({ 'retry-after-ms': '600' }), tooMany({ 'retry-after-ms': '600' }), null]),
    });
    expect(out).toMatchObject({ ok: false, attempts: 2, rateLimited: 2, error: 'retry time budget used up' });
    expect(clock.sleeps).toEqual([600]);
  });

  it('lets the kill switch through instead of retrying', async () => {
    const s = new FullJitterRetry({ clock: fakeClock() });
    await expect(
      s.execute({ customerId: 'c', chargedTokens: 1, send: sender([tooMany(), new KillSwitchError()]) }),
    ).rejects.toBeInstanceOf(KillSwitchError);
  });

  it('does not retry other errors', async () => {
    const s = new FullJitterRetry({ clock: fakeClock() });
    const out = await s.execute({
      customerId: 'c',
      chargedTokens: 1,
      send: sender([new LlmHttpError(400, {}, { message: 'bad' })]),
    });
    expect(out).toMatchObject({ ok: false, attempts: 1, rateLimited: 0 });
  });
});
