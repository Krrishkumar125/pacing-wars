/**
 * What a run was started with, saved by the simulator so the dashboard and
 * the report rebuild the same workload even when they run with other settings.
 */
import type { Redis } from 'ioredis';

export interface RunMeta {
  customers: number;
  seed: number;
  spreadMs: number;
  jobs: number;
  startedAt: number;
}

const WEEK_S = 7 * 24 * 3600;
export const runMetaKey = (runId: string) => `pw:run:${runId}:meta`;

export function parseRunMeta(raw: string | null): RunMeta | undefined {
  if (!raw) return undefined;
  try {
    const m = JSON.parse(raw) as Partial<RunMeta>;
    const nums = [m.customers, m.seed, m.spreadMs, m.jobs, m.startedAt];
    return nums.every((n) => typeof n === 'number' && Number.isFinite(n)) ? (m as RunMeta) : undefined;
  } catch {
    return undefined;
  }
}

export async function writeRunMeta(redis: Redis, runId: string, meta: RunMeta): Promise<void> {
  await redis.set(runMetaKey(runId), JSON.stringify(meta), 'EX', WEEK_S);
}

export async function readRunMeta(redis: Redis, runId: string): Promise<RunMeta | undefined> {
  return parseRunMeta(await redis.get(runMetaKey(runId)));
}
