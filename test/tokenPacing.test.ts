import { createPacer } from 'llm-pacer';
import { describe, expect, it } from 'vitest';
import { LlmHttpError } from '../src/llm/client.js';
import { TokenPacing } from '../src/strategies/tokenPacing.js';
import { KillSwitchError } from '../src/strategies/types.js';

const ok = { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }, headers: {} };

describe('TokenPacing', () => {
  it('keeps calls inside the budget: the second call waits instead of being sent early', async () => {
    const pacer = createPacer({ name: 't1', limits: { tpm: 1_000 }, windowMs: 400, jitterMs: 0 });
    const s = new TokenPacing({ pacerFor: () => pacer });
    const sentAt: number[] = [];
    const send = async () => {
      sentAt.push(Date.now());
      return ok;
    };
    const a = await s.execute({ customerId: 'c', chargedTokens: 800, send });
    const b = await s.execute({ customerId: 'c', chargedTokens: 800, send });
    expect(a).toEqual({ ok: true, attempts: 1, rateLimited: 0 });
    expect(b).toEqual({ ok: true, attempts: 1, rateLimited: 0 });
    // 600 more tokens at 1000 per 400 ms is about 240 ms.
    expect(sentAt[1]! - sentAt[0]!).toBeGreaterThanOrEqual(200);
  });

  it('counts a 429 that slips through and retries after the provider pause', async () => {
    const pacer = createPacer({ name: 't2', limits: { rpm: 100 }, jitterMs: 0 });
    const s = new TokenPacing({ pacerFor: () => pacer, retries: 2 });
    let calls = 0;
    const out = await s.execute({
      customerId: 'c',
      chargedTokens: 10,
      send: async () => {
        if (calls++ === 0) throw new LlmHttpError(429, { 'retry-after-ms': '50' }, { type: 'rate_limit_error' });
        return ok;
      },
    });
    expect(out).toEqual({ ok: true, attempts: 2, rateLimited: 1 });
  });

  it('reports failure when the budget cannot fit the job in time', async () => {
    const pacer = createPacer({ name: 't3', limits: { tpm: 100 }, windowMs: 60_000 });
    const s = new TokenPacing({ pacerFor: () => pacer, maxWaitMs: 50 });
    await s.execute({ customerId: 'c', chargedTokens: 100, send: async () => ok });
    const out = await s.execute({ customerId: 'c', chargedTokens: 100, send: async () => ok });
    expect(out.ok).toBe(false);
    expect(out.attempts).toBe(0);
  });

  it('lets the kill switch through', async () => {
    const pacer = createPacer({ name: 't4', limits: { rpm: 100 } });
    const s = new TokenPacing({ pacerFor: () => pacer });
    await expect(
      s.execute({
        customerId: 'c',
        chargedTokens: 1,
        send: async () => {
          throw new KillSwitchError();
        },
      }),
    ).rejects.toBeInstanceOf(KillSwitchError);
  });
});
