/**
 * The job processor: one LLM job for one customer.
 *
 * 1. Kill switch on? Put the job back (delayed) without calling the provider.
 *    It is checked again before every single provider call, so jobs that are
 *    already retrying or waiting for budget stop sending too.
 * 2. Ask Flagsmith which strategy this customer gets.
 * 3. Run the call through that strategy.
 * 4. Record the outcome exactly once (a Redis SET NX guards against a stalled
 *    job being processed twice), as Flagsmith events and as a local run log.
 *
 * A job that gives up is still recorded (job_done_within_60s = 0) and then
 * completes; BullMQ retries are off for these jobs so nothing is counted twice.
 */
import { ON_TIME_THRESHOLD_MS, type Strategy } from '../experiment.js';
import type { ExperimentGateway } from '../flagsmith/gateway.js';
import { estimatePromptTokens } from '../fake-llm/server.js';
import type { ChatFn } from '../llm/client.js';
import { isRateLimited, syntheticPrompt } from '../llm/client.js';
import type { Clock } from '../lib/clock.js';
import { KillSwitchError, type CallStrategy } from '../strategies/types.js';
import type { AttemptOutcome, Telemetry } from './telemetry.js';

export interface LlmJobData {
  runId: string;
  customerId: string;
  seq: number;
  promptTokens: number;
  maxTokens: number;
  /** Epoch ms when the job was enqueued. Latency is measured from here, so queue wait counts. */
  enqueuedAt: number;
}

export interface JobRecord {
  runId: string;
  jobId: string;
  customerId: string;
  strategy: Strategy;
  ok: boolean;
  attempts: number;
  rateLimited: number;
  latencyMs: number;
  onTime: boolean;
  finishedAt: number;
  error?: string;
}

export interface OutcomeStore {
  /** Returns true the first time it is called for a job id, false after. */
  claim(jobId: string): Promise<boolean>;
  append(record: JobRecord): Promise<void>;
}

export interface ProcessorDeps {
  gateway: ExperimentGateway;
  strategies: Record<Strategy, CallStrategy>;
  chat: ChatFn;
  outcomes: OutcomeStore;
  clock: Clock;
  /** Optional per second counters for the live dashboard. */
  telemetry?: Telemetry;
}

export type ProcessResult = { status: 'paused' } | { status: 'duplicate' } | { status: 'done'; record: JobRecord };

export async function processLlmJob(jobId: string, data: LlmJobData, deps: ProcessorDeps): Promise<ProcessResult> {
  const count = (strategy: Strategy | 'none', outcome: AttemptOutcome) =>
    deps.telemetry?.count(data.runId, strategy, outcome, deps.clock.now());
  if (await deps.gateway.isPaused()) {
    count('none', 'parked');
    return { status: 'paused' };
  }

  const strategy = await deps.gateway.strategyFor(data.customerId);
  const prompt = syntheticPrompt(data.promptTokens);
  const chargedTokens = estimatePromptTokens([{ content: prompt }]) + data.maxTokens;
  let outcome;
  try {
    outcome = await deps.strategies[strategy].execute({
      customerId: data.customerId,
      chargedTokens,
      send: async () => {
        if (await deps.gateway.isPaused()) throw new KillSwitchError();
        try {
          const res = await deps.chat({ apiKey: data.customerId, prompt, maxTokens: data.maxTokens });
          count(strategy, 'ok');
          return res;
        } catch (err) {
          count(strategy, isRateLimited(err) ? '429' : 'error');
          throw err;
        }
      },
    });
  } catch (err) {
    if (err instanceof KillSwitchError) {
      count(strategy, 'parked');
      return { status: 'paused' };
    }
    throw err;
  }

  const finishedAt = deps.clock.now();
  const latencyMs = finishedAt - data.enqueuedAt;
  const record: JobRecord = {
    runId: data.runId,
    jobId,
    customerId: data.customerId,
    strategy,
    ok: outcome.ok,
    attempts: outcome.attempts,
    rateLimited: outcome.rateLimited,
    latencyMs,
    onTime: outcome.ok && latencyMs <= ON_TIME_THRESHOLD_MS,
    finishedAt,
    ...(outcome.error ? { error: outcome.error } : {}),
  };

  if (!(await deps.outcomes.claim(jobId))) return { status: 'duplicate' };
  deps.gateway.recordJob({
    customerId: record.customerId,
    onTime: record.onTime,
    rateLimited: record.rateLimited,
    latencyMs: record.latencyMs,
  });
  await deps.outcomes.append(record);
  return { status: 'done', record };
}
