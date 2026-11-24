import { TokenBucket } from './tokenBucket.js';

export interface PlanLimits {
  /** Requests per window. */
  rpm: number;
  /** Tokens per window (prompt + max_tokens, charged at admission like OpenAI). */
  tpm: number;
}

export interface LimiterOptions {
  windowMs?: number;
  /**
   * OpenAI: "unsuccessful requests contribute to your per-minute limit, so
   * continuously resending a request won't work." On by default.
   */
  countRejectedRequests?: boolean;
}

export type Admission =
  | { ok: true; headers: Record<string, string> }
  | { ok: false; retryAfterMs: number; reason: 'rpm' | 'tpm' | 'too_large'; headers: Record<string, string> };

const fmt = (ms: number) => `${(ms / 1000).toFixed(3)}s`;

/** Rate limits for one API key: an RPM bucket and a TPM bucket, checked together. */
export class KeyLimiter {
  private readonly requests: TokenBucket;
  private readonly tokens: TokenBucket;
  private readonly countRejected: boolean;

  constructor(
    readonly limits: PlanLimits,
    now: number,
    opts: LimiterOptions = {},
  ) {
    const windowMs = opts.windowMs ?? 60_000;
    this.requests = new TokenBucket(limits.rpm, windowMs, now);
    this.tokens = new TokenBucket(limits.tpm, windowMs, now);
    this.countRejected = opts.countRejectedRequests ?? true;
  }

  admit(tokens: number, now: number): Admission {
    const headers = () => ({
      'x-ratelimit-limit-requests': String(this.limits.rpm),
      'x-ratelimit-limit-tokens': String(this.limits.tpm),
      'x-ratelimit-remaining-requests': String(Math.max(0, Math.floor(this.requests.available(now)))),
      'x-ratelimit-remaining-tokens': String(Math.max(0, Math.floor(this.tokens.available(now)))),
      'x-ratelimit-reset-requests': fmt(this.requests.msUntilFull(now)),
      'x-ratelimit-reset-tokens': fmt(this.tokens.msUntilFull(now)),
    });

    if (tokens > this.limits.tpm) {
      return { ok: false, retryAfterMs: 0, reason: 'too_large', headers: headers() };
    }
    const waitReq = this.requests.waitFor(1, now);
    const waitTok = this.tokens.waitFor(tokens, now);
    if (waitReq === 0 && waitTok === 0) {
      this.requests.take(1, now);
      this.tokens.take(tokens, now);
      return { ok: true, headers: headers() };
    }
    if (this.countRejected) this.requests.charge(1, now);
    const reason = waitReq >= waitTok ? 'rpm' : 'tpm';
    // Report the wait for the original request; after charging a rejected request
    // the true wait can be longer, which is exactly why hammering does not work.
    return { ok: false, retryAfterMs: Math.max(waitReq, waitTok), reason, headers: headers() };
  }
}
