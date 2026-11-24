import { Redis } from 'ioredis';
import { readRecords } from '../src/worker/outcomeStore.js';
import { summarizeRun } from '../src/report/stats.js';
const r = new Redis();
const recs = await readRecords(r, process.argv[2]!);
console.log(JSON.stringify(summarizeRun(process.argv[2]!, recs), null, 1));
await r.quit();
