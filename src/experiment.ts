/**
 * The experiment, in one place. Every name here must match what the
 * bootstrap script creates in Flagsmith, so both read from this file.
 */

/** Multivariate flag that decides how a customer's jobs call the LLM API. */
export const STRATEGY_FLAG = 'llm_call_strategy';

/** Control (A): the flag's base value. Flagsmith reports it as the "control" variant. */
export const CONTROL_VALUE = 'full_jitter_retry';
/** Variant (B): a labelled multivariate option. */
export const VARIANT_KEY = 'token_pacing';
export const VARIANT_VALUE = 'token_pacing';

export type Strategy = typeof CONTROL_VALUE | typeof VARIANT_VALUE;

/** Kill switch. When enabled, workers stop picking up LLM jobs within one flag refresh. */
export const KILL_SWITCH_FLAG = 'llm_jobs_paused';

/** Primary metric event. Sent once per job with value 1 (done within 60 s) or 0. Mean aggregation. */
export const EVENT_ON_TIME = 'job_done_within_60s';
/** Guardrail event. Sent once per job with the number of 429s the job received. Mean aggregation. */
export const EVENT_429S = 'provider_429s_per_job';
/** Informational. End-to-end seconds from enqueue to finish. Mean aggregation. */
export const EVENT_LATENCY = 'job_latency_seconds';

export const ON_TIME_THRESHOLD_MS = 60_000;

export const HYPOTHESIS =
  'When a customer sends a burst of LLM jobs that is bigger than its rate limit, ' +
  'pacing calls on the client with a shared token budget (token_pacing) finishes more jobs ' +
  'within 60 seconds than retrying on 429 with full jitter (full_jitter_retry), ' +
  'and it cuts 429s per job.';

export function parseStrategy(value: unknown): Strategy {
  return value === VARIANT_VALUE ? VARIANT_VALUE : CONTROL_VALUE;
}
