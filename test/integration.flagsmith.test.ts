/**
 * The worker's Flagsmith gateway against a real Flagsmith server: the
 * multivariate flag splits customers between both strategies, each customer
 * keeps its strategy, and the kill switch reaches the gateway on the next
 * flag refresh.
 *
 * Opt in, because it changes flags in a Flagsmith environment. Point it at a
 * throwaway environment with a running experiment, never the one that holds
 * the real run:
 *
 *   FLAGSMITH_ENV=IntegrationTest npm run bootstrap && npm run experiment -- start
 *   set -a; . ./.env.flagsmith; set +a
 *   FLAGSMITH_IT=1 FLAGSMITH_ADMIN_TOKEN=... npm test
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eventsUrlFor } from '../src/config.js';
import { CONTROL_VALUE, KILL_SWITCH_FLAG, VARIANT_VALUE } from '../src/experiment.js';
import { FlagsmithAdminApi } from '../src/flagsmith/adminApi.js';
import { FlagsmithGateway } from '../src/flagsmith/gateway.js';

const {
  FLAGSMITH_IT,
  FLAGSMITH_API_URL = 'http://localhost:8000/api/v1/',
  FLAGSMITH_ENVIRONMENT_KEY: envKey = '',
  FLAGSMITH_SERVER_KEY: serverKey = '',
  FLAGSMITH_ADMIN_TOKEN: adminToken = '',
} = process.env;
const enabled = FLAGSMITH_IT === '1' && envKey !== '' && serverKey !== '' && adminToken !== '';

/** Environments that hold real experiment data. The test refuses to touch them. */
const PROTECTED_ENVIRONMENTS = new Set(['Experiment', 'Production']);
const REFRESH_SECONDS = 1;

async function waitFor(check: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return check();
}

describe.skipIf(!enabled)('Flagsmith gateway (real server)', () => {
  const admin = new FlagsmithAdminApi({ apiUrl: FLAGSMITH_API_URL, token: adminToken });
  let gateway: FlagsmithGateway;

  beforeAll(async () => {
    const environment = await admin.request<{ name: string }>('GET', `environments/${envKey}/`);
    if (PROTECTED_ENVIRONMENTS.has(environment.name)) {
      throw new Error(`refusing to run against the "${environment.name}" environment`);
    }
    await admin.setFlagEnabled(envKey, KILL_SWITCH_FLAG, false);
    gateway = new FlagsmithGateway({
      serverKey,
      apiUrl: FLAGSMITH_API_URL,
      eventsApiUrl: eventsUrlFor(FLAGSMITH_API_URL),
      refreshSeconds: REFRESH_SECONDS,
    });
  });

  afterAll(async () => {
    await admin.setFlagEnabled(envKey, KILL_SWITCH_FLAG, false);
    await gateway?.close();
  });

  it('splits customers between both strategies and keeps each customer on one', async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `it-flag-${String(i).padStart(4, '0')}`);
    const first = await Promise.all(ids.map((id) => gateway.strategyFor(id)));
    const again = await Promise.all(ids.map((id) => gateway.strategyFor(id)));

    expect(again).toEqual(first);
    const pacing = first.filter((s) => s === VARIANT_VALUE).length;
    const control = first.filter((s) => s === CONTROL_VALUE).length;
    expect(pacing + control).toBe(ids.length);
    // 50/50 split on 60 customers: both arms well represented.
    expect(pacing).toBeGreaterThanOrEqual(15);
    expect(control).toBeGreaterThanOrEqual(15);
  });

  it('sees the kill switch turn on and off within a flag refresh', async () => {
    expect(await gateway.isPaused()).toBe(false);

    await admin.setFlagEnabled(envKey, KILL_SWITCH_FLAG, true);
    expect(await waitFor(() => gateway.isPaused(), REFRESH_SECONDS * 5_000)).toBe(true);

    await admin.setFlagEnabled(envKey, KILL_SWITCH_FLAG, false);
    expect(await waitFor(async () => !(await gateway.isPaused()), REFRESH_SECONDS * 5_000)).toBe(true);
  }, 20_000);
});
