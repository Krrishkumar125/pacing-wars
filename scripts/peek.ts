/**
 * Print the job log summary for a run while it is still going.
 *
 *   npm run peek -- run-1
 */
import { Redis } from 'ioredis';
import { loadConfig } from '../src/config.js';
import { summarizeRun } from '../src/report/stats.js';
import { readRecords } from '../src/worker/outcomeStore.js';

const runId = process.argv[2];
if (!runId) throw new Error('usage: npm run peek -- <run id>');
const redis = new Redis(loadConfig().redisUrl);
console.log(JSON.stringify(summarizeRun(runId, await readRecords(redis, runId)), null, 1));
await redis.quit();
