import type { Redis } from 'ioredis';
import type { JobRecord, OutcomeStore } from './processor.js';

const WEEK_S = 7 * 24 * 3600;
export const recordsKey = (runId: string) => `pw:run:${runId}:records`;

/** Run log in Redis: one list per run, plus a SET NX marker per job so an outcome is stored once. */
export class RedisOutcomeStore implements OutcomeStore {
  constructor(private readonly redis: Redis) {}

  async claim(jobId: string): Promise<boolean> {
    return (await this.redis.set(`pw:outcome:${jobId}`, '1', 'EX', WEEK_S, 'NX')) === 'OK';
  }

  async append(record: JobRecord): Promise<void> {
    const key = recordsKey(record.runId);
    await this.redis.multi().rpush(key, JSON.stringify(record)).expire(key, WEEK_S).exec();
  }
}

export async function readRecords(redis: Redis, runId: string): Promise<JobRecord[]> {
  const raw = await redis.lrange(recordsKey(runId), 0, -1);
  return raw.map((r) => JSON.parse(r) as JobRecord);
}

export class MemoryOutcomeStore implements OutcomeStore {
  readonly records: JobRecord[] = [];
  private readonly seen = new Set<string>();
  async claim(jobId: string) {
    if (this.seen.has(jobId)) return false;
    this.seen.add(jobId);
    return true;
  }
  async append(record: JobRecord) {
    this.records.push(record);
  }
}
