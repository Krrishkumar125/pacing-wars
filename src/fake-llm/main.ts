import { envBool, envNumber } from '../lib/env.js';
import { limitsForKey } from '../sim/customers.js';
import { createFakeLlmServer } from './server.js';

const port = envNumber('FAKE_LLM_PORT', 4010);
const seed = envNumber('SIM_SEED', 42);
const { server } = createFakeLlmServer({
  limitsForKey: (key) => limitsForKey(key, seed),
  limiter: { countRejectedRequests: envBool('FAKE_LLM_COUNT_REJECTED', true) },
  baseLatencyMs: envNumber('FAKE_LLM_BASE_LATENCY_MS', 200),
  msPerToken: envNumber('FAKE_LLM_MS_PER_TOKEN', 3),
});
server.listen(port, '127.0.0.1', () => {
  console.log(`fake LLM API listening on http://127.0.0.1:${port} (seed ${seed})`);
});
const stop = () => server.close(() => process.exit(0));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
