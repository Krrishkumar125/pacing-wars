/**
 * Variant (B): pace calls on the client with llm-pacer. Every call reserves
 * its tokens from one budget per customer (kept in Redis, shared by every
 * worker process) and waits for room before it is sent, so the provider
 * should rarely answer 429. If it still does, llm-pacer pauses the whole
 * budget for the provider's retry-after and retries.
 *
 * The provider charges prompt + max_tokens at admission (like OpenAI), so the
 * lease keeps that full estimate instead of settling down to real usage.
 */
import type { Pacer } from 'llm-pacer';
import { isRateLimited } from '../llm/client.js';
import { KillSwitchError, type CallStrategy, type JobCall, type StrategyOutcome } from './types.js';

export interface TokenPacingOptions {
  /** Returns the pacer (budget) for one customer. Cache it; creating one is cheap but not free. */
  pacerFor: (customerId: string) => Pacer;
  /** Retries after a 429 that slipped through. */
  retries?: number;
  /** Longest a job waits for budget before giving up. Same 5 minute budget as the control. */
  maxWaitMs?: number;
}

export class TokenPacing implements CallStrategy {
  readonly name = 'token_pacing';
  private readonly retries: number;
  private readonly maxWaitMs: number;

  constructor(private readonly opts: TokenPacingOptions) {
    this.retries = opts.retries ?? 5;
    this.maxWaitMs = opts.maxWaitMs ?? 5 * 60_000;
  }

  async execute(call: JobCall): Promise<StrategyOutcome> {
    const pacer = this.opts.pacerFor(call.customerId);
    let attempts = 0;
    let rateLimited = 0;
    try {
      await pacer.run(
        async () => {
          attempts++;
          try {
            return await call.send();
          } catch (err) {
            if (isRateLimited(err)) rateLimited++;
            throw err;
          }
        },
        {
          tokens: call.chargedTokens,
          headers: (r) => r.headers,
          retries: this.retries,
          maxWaitMs: this.maxWaitMs,
        },
      );
      return { ok: true, attempts, rateLimited };
    } catch (err) {
      if (err instanceof KillSwitchError) throw err;
      return { ok: false, attempts, rateLimited, error: String((err as Error).message ?? err) };
    }
  }
}
