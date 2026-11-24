import { DelayedError, Worker, type ConnectionOptions } from 'bullmq';
import { QUEUE_NAME } from '../config.js';
import type { Strategy } from '../experiment.js';
import type { CallStrategy } from '../strategies/types.js';
import { processLlmJob, type LlmJobData, type ProcessorDeps } from './processor.js';

export interface WorkerOptions {
  connection: ConnectionOptions;
  concurrency: number;
  pausedRecheckMs: number;
  /** Strategies can depend on the run (pacing budgets are named per run). */
  strategiesFor: (runId: string) => Record<Strategy, CallStrategy>;
  deps: Omit<ProcessorDeps, 'strategies'>;
  queueName?: string;
}

/** A BullMQ worker that runs processLlmJob and parks jobs while the kill switch is on. */
export function createLlmWorker(opts: WorkerOptions): Worker<LlmJobData> {
  return new Worker<LlmJobData>(
    opts.queueName ?? QUEUE_NAME,
    async (job, token) => {
      const result = await processLlmJob(job.id!, job.data, {
        ...opts.deps,
        strategies: opts.strategiesFor(job.data.runId),
      });
      if (result.status === 'paused') {
        await job.moveToDelayed(Date.now() + opts.pausedRecheckMs, token);
        throw new DelayedError();
      }
      return result.status === 'done' ? { ok: result.record.ok, onTime: result.record.onTime } : result;
    },
    { connection: opts.connection, concurrency: opts.concurrency },
  );
}
