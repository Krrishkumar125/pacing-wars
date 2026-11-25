import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createDashboardServer, type DashboardDeps } from '../src/dashboard/server.js';
import { buildState } from '../src/dashboard/state.js';
import { CONTROL_VALUE, VARIANT_VALUE, type Strategy } from '../src/experiment.js';
import type { JobRecord } from '../src/worker/processor.js';
import type { TelemetryPoint } from '../src/worker/telemetry.js';

const T0 = 1_700_000_000_000;

const rec = (customerId: string, strategy: Strategy, onTime: boolean, finishedAt: number): JobRecord => ({
  runId: 'r1',
  jobId: `${customerId}-${finishedAt}`,
  customerId,
  strategy,
  ok: true,
  attempts: 1,
  rateLimited: onTime ? 0 : 2,
  latencyMs: 1_000,
  onTime,
  finishedAt,
});
const pt = (second: number, strategy: string, outcome: TelemetryPoint['outcome'], count: number): TelemetryPoint => ({
  second,
  strategy,
  outcome,
  count,
});

describe('buildState', () => {
  const s0 = T0 / 1000;
  const state = buildState(
    [
      rec('a', CONTROL_VALUE, true, T0 + 1_500),
      rec('a', CONTROL_VALUE, false, T0 + 6_200),
      rec('b', VARIANT_VALUE, true, T0 + 2_000),
    ],
    [
      pt(s0, CONTROL_VALUE, 'ok', 3),
      pt(s0, CONTROL_VALUE, '429', 5),
      pt(s0 + 2, VARIANT_VALUE, 'ok', 4),
      pt(s0 + 3, 'none', 'parked', 7),
    ],
    { runId: 'r1', expectedJobs: 10 },
  );

  it('lays provider answers out per second from the first activity', () => {
    expect(state.seconds).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(state.provider[CONTROL_VALUE].ok).toEqual([3, 0, 0, 0, 0, 0, 0]);
    expect(state.provider[CONTROL_VALUE].rateLimited).toEqual([5, 0, 0, 0, 0, 0, 0]);
    expect(state.provider[VARIANT_VALUE].ok).toEqual([0, 0, 4, 0, 0, 0, 0]);
    expect(state.parked).toEqual([0, 0, 0, 7, 0, 0, 0]);
  });

  it('tracks the cumulative on time share per arm in 5 s steps', () => {
    expect(state.onTime.t).toEqual([5, 10]);
    expect(state.onTime[CONTROL_VALUE]).toEqual([1, 0.5]);
    expect(state.onTime[VARIANT_VALUE]).toEqual([1, 1]);
  });

  it('summarizes each arm and the progress', () => {
    expect(state.recordedJobs).toBe(3);
    expect(state.expectedJobs).toBe(10);
    expect(state.arms[CONTROL_VALUE]).toMatchObject({ customers: 1, jobs: 2, onTimeRate: 0.5, rateLimitedPerJob: 1 });
    expect(state.arms[VARIANT_VALUE]).toMatchObject({ customers: 1, jobs: 1, onTimeRate: 1 });
  });

  it('is empty, not broken, before anything happened', () => {
    const empty = buildState([], [], { runId: 'r0', expectedJobs: 5 });
    expect(empty.seconds).toEqual([]);
    expect(empty.onTime.t).toEqual([]);
    expect(empty.flagsmith).toBeNull();
  });
});

describe('dashboard server', () => {
  let close: (() => void) | undefined;
  afterEach(() => close?.());

  async function start(deps: Partial<DashboardDeps> = {}) {
    const server = createDashboardServer({
      listRuns: async () => ['r1'],
      loadState: async (runId) => buildState([], [], { runId, expectedJobs: 1 }),
      ...deps,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    close = () => server.close();
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { base };
  }

  it('serves the page, the run list and a state', async () => {
    const { base } = await start();
    const page = await fetch(base + '/');
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(await page.text()).toContain('Pacing Wars, live');
    expect(await (await fetch(base + '/api/runs')).json()).toEqual(['r1']);
    expect((await (await fetch(base + '/api/state?run=r1')).json()).runId).toBe('r1');
  });

  it('rejects run ids that are not plain names', async () => {
    const { base } = await start();
    expect((await fetch(base + '/api/state?run=' + encodeURIComponent('a b<script>'))).status).toBe(400);
  });

  it('kill switch: refused without an admin token, refused without the header, works with both', async () => {
    const noAdmin = await start();
    const post = (b: string, headers: Record<string, string> = {}, body = '{"on":true}') =>
      fetch(b + '/api/kill', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
    expect((await post(noAdmin.base, { 'x-pacing-wars': '1' })).status).toBe(403);
    close?.();

    const calls: boolean[] = [];
    const { base } = await start({
      setKillSwitch: async (on) => {
        calls.push(on);
        return on;
      },
    });
    expect((await post(base)).status).toBe(403);
    expect((await post(base, { 'x-pacing-wars': '1' }, '{"on":"yes"}')).status).toBe(400);
    const ok = await post(base, { 'x-pacing-wars': '1' });
    expect(await ok.json()).toEqual({ killSwitchOn: true });
    expect(calls).toEqual([true]);
  });
});
