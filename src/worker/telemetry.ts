/**
 * Per second counters of what each arm sends to the provider, for the live
 * dashboard. The job log only knows a job's totals once it finishes; these
 * counters show the retry storm while it happens.
 *
 * Stored as one Redis hash per run: field `<epoch second>|<strategy>|<outcome>`.
 */
import type { Redis } from 'ioredis';
import type { Strategy } from '../experiment.js';

/** ok and 429 are provider answers; parked means the kill switch held the job back. */
export type AttemptOutcome = 'ok' | '429' | 'error' | 'parked';

export interface Telemetry {
  /** Fire and forget. Must never throw into the job. */
  count(runId: string, strategy: Strategy | 'none', outcome: AttemptOutcome, atMs: number): void;
}

const DAY_S = 24 * 3600;
export const telemetryKey = (runId: string) => `pw:run:${runId}:ts`;
export const telemetryField = (atMs: number, strategy: string, outcome: AttemptOutcome) =>
  `${Math.floor(atMs / 1000)}|${strategy}|${outcome}`;

export class RedisTelemetry implements Telemetry {
  constructor(private readonly redis: Redis) {}

  count(runId: string, strategy: Strategy | 'none', outcome: AttemptOutcome, atMs: number): void {
    const key = telemetryKey(runId);
    this.redis
      .multi()
      .hincrby(key, telemetryField(atMs, strategy, outcome), 1)
      .expire(key, DAY_S)
      .exec()
      .catch(() => undefined);
  }
}

export interface TelemetryPoint {
  second: number;
  strategy: string;
  outcome: AttemptOutcome;
  count: number;
}

export function parseTelemetry(hash: Record<string, string>): TelemetryPoint[] {
  const out: TelemetryPoint[] = [];
  for (const [field, value] of Object.entries(hash)) {
    const [sec, strategy, outcome] = field.split('|');
    const second = Number(sec);
    const count = Number(value);
    if (!Number.isFinite(second) || !strategy || !outcome || !Number.isFinite(count)) continue;
    out.push({ second, strategy, outcome: outcome as AttemptOutcome, count });
  }
  return out.sort((a, b) => a.second - b.second);
}

export async function readTelemetry(redis: Redis, runId: string): Promise<TelemetryPoint[]> {
  return parseTelemetry(await redis.hgetall(telemetryKey(runId)));
}

export class MemoryTelemetry implements Telemetry {
  readonly points: Array<{ runId: string; strategy: string; outcome: AttemptOutcome; atMs: number }> = [];
  count(runId: string, strategy: Strategy | 'none', outcome: AttemptOutcome, atMs: number): void {
    this.points.push({ runId, strategy, outcome, atMs });
  }
}
