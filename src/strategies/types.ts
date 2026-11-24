import type { ChatResult } from '../llm/client.js';

export interface JobCall {
  customerId: string;
  /** Tokens the provider will charge: prompt estimate + max_tokens. */
  chargedTokens: number;
  /** Sends the request once. Rejects with LlmHttpError on non-2xx. */
  send: () => Promise<ChatResult>;
}

export interface StrategyOutcome {
  ok: boolean;
  /** Requests that reached the provider. */
  attempts: number;
  /** 429 answers received by this job. The guardrail metric. */
  rateLimited: number;
  error?: string;
}

export interface CallStrategy {
  readonly name: string;
  execute(call: JobCall): Promise<StrategyOutcome>;
}

/**
 * Thrown by JobCall.send when the kill switch is on. Strategies must let it
 * through (no retry, no failure record) so the processor can park the job.
 */
export class KillSwitchError extends Error {
  constructor() {
    super('kill switch is on');
    this.name = 'KillSwitchError';
  }
}
