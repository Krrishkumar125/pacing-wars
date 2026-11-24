/**
 * Control (A): send now; on 429, wait and retry with "full jitter" backoff:
 *   delay = random(0, min(cap, base * 2^attempt))
 * (Marc Brooker, AWS Architecture Blog, "Exponential Backoff And Jitter").
 * When the provider sends retry-after, the delay is at least that long, as
 * OpenAI's docs ask. This makes the control as strong as common practice.
 */
import { isRateLimited } from '../llm/client.js';
import { realClock, type Clock } from '../lib/clock.js';
import type { CallStrategy, JobCall, StrategyOutcome } from './types.js';

export interface FullJitterOptions {
  baseMs?: number;
  capMs?: number;
  /** Total attempts including the first. */
  maxAttempts?: number;
  honorRetryAfter?: boolean;
  clock?: Clock;
  random?: () => number;
}

export function fullJitterDelay(attempt: number, baseMs: number, capMs: number, random: () => number): number {
  return Math.floor(random() * Math.min(capMs, baseMs * 2 ** attempt));
}

export function retryAfterMs(headers: Record<string, string>): number | undefined {
  const ms = Number(headers['retry-after-ms']);
  if (Number.isFinite(ms) && ms >= 0) return ms;
  const s = Number(headers['retry-after']);
  if (Number.isFinite(s) && s >= 0) return s * 1000;
  return undefined;
}

export class FullJitterRetry implements CallStrategy {
  readonly name = 'full_jitter_retry';
  private readonly baseMs: number;
  private readonly capMs: number;
  private readonly maxAttempts: number;
  private readonly honorRetryAfter: boolean;
  private readonly clock: Clock;
  private readonly random: () => number;

  constructor(opts: FullJitterOptions = {}) {
    this.baseMs = opts.baseMs ?? 500;
    this.capMs = opts.capMs ?? 30_000;
    this.maxAttempts = opts.maxAttempts ?? 10;
    this.honorRetryAfter = opts.honorRetryAfter ?? true;
    this.clock = opts.clock ?? realClock;
    this.random = opts.random ?? Math.random;
  }

  async execute(call: JobCall): Promise<StrategyOutcome> {
    let rateLimited = 0;
    for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
      try {
        await call.send();
        return { ok: true, attempts: attempt + 1, rateLimited };
      } catch (err) {
        if (!isRateLimited(err)) {
          return { ok: false, attempts: attempt + 1, rateLimited, error: String((err as Error).message ?? err) };
        }
        rateLimited++;
        if (attempt + 1 >= this.maxAttempts) break;
        let delay = fullJitterDelay(attempt, this.baseMs, this.capMs, this.random);
        const hint = this.honorRetryAfter ? retryAfterMs(err.headers) : undefined;
        if (hint !== undefined) delay = Math.max(delay, hint);
        await this.clock.sleep(delay);
      }
    }
    return { ok: false, attempts: this.maxAttempts, rateLimited, error: 'gave up after repeated 429s' };
  }
}
