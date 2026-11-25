/**
 * Builds what the live dashboard shows from the job log and the per second
 * provider counters. Pure functions, so the numbers on screen are tested.
 */
import { CONTROL_VALUE, VARIANT_VALUE, type Strategy } from '../experiment.js';
import { summarizeArm, type ArmSummary } from '../report/stats.js';
import type { JobRecord } from '../worker/processor.js';
import type { TelemetryPoint } from '../worker/telemetry.js';

export interface ArmSeries {
  /** Provider answers per second. */
  ok: number[];
  rateLimited: number[];
}

export interface FlagsmithPanel {
  killSwitchOn: boolean | null;
  experiment: { name?: string; status?: string; rolloutDecision?: string | null } | null;
  /** Latest computed result for the primary metric, if Flagsmith has one. */
  primary: { lift: number; ciLow: number; ciHigh: number; chanceToWin: number } | null;
  canControl: boolean;
}

export interface DashboardState {
  runId: string;
  expectedJobs: number;
  recordedJobs: number;
  arms: Record<Strategy, ArmSummary>;
  /** Seconds since the first activity of the run, one entry per second. */
  seconds: number[];
  provider: Record<Strategy, ArmSeries>;
  parked: number[];
  /** Share of finished jobs done within 60 s, cumulative, sampled every `onTimeStepS` seconds. */
  onTime: { t: number[] } & Record<Strategy, Array<number | null>>;
  onTimeStepS: number;
  flagsmith: FlagsmithPanel | null;
}

export interface BuildOptions {
  runId: string;
  expectedJobs: number;
  flagsmith?: FlagsmithPanel | null;
  onTimeStepS?: number;
}

export function buildState(records: JobRecord[], telemetry: TelemetryPoint[], opts: BuildOptions): DashboardState {
  const step = opts.onTimeStepS ?? 5;
  let firstSecond = Infinity;
  let lastSecond = -Infinity;
  const see = (sec: number) => {
    if (sec < firstSecond) firstSecond = sec;
    if (sec > lastSecond) lastSecond = sec;
  };
  for (const p of telemetry) see(p.second);
  for (const r of records) see(Math.floor(r.finishedAt / 1000));
  const length = Number.isFinite(firstSecond) ? lastSecond - firstSecond + 1 : 0;
  const zeros = () => new Array<number>(length).fill(0);
  const provider = {
    [CONTROL_VALUE]: { ok: zeros(), rateLimited: zeros() },
    [VARIANT_VALUE]: { ok: zeros(), rateLimited: zeros() },
  } as Record<Strategy, ArmSeries>;
  const parked = zeros();
  for (const p of telemetry) {
    const i = p.second - firstSecond;
    if (i < 0 || i >= length) continue;
    if (p.outcome === 'parked') parked[i]! += p.count;
    else if (p.strategy === CONTROL_VALUE || p.strategy === VARIANT_VALUE) {
      if (p.outcome === 'ok') provider[p.strategy].ok[i]! += p.count;
      if (p.outcome === '429') provider[p.strategy].rateLimited[i]! += p.count;
    }
  }

  const onTime = { t: [] as number[], [CONTROL_VALUE]: [], [VARIANT_VALUE]: [] } as DashboardState['onTime'];
  const sorted = [...records].sort((a, b) => a.finishedAt - b.finishedAt);
  const acc = { [CONTROL_VALUE]: { n: 0, on: 0 }, [VARIANT_VALUE]: { n: 0, on: 0 } };
  let k = 0;
  for (let t = 0; t < length; t += step) {
    const until = (firstSecond + t + step) * 1000;
    while (k < sorted.length && sorted[k]!.finishedAt < until) {
      const r = sorted[k++]!;
      acc[r.strategy].n++;
      if (r.onTime) acc[r.strategy].on++;
    }
    onTime.t.push(t + step);
    for (const s of [CONTROL_VALUE, VARIANT_VALUE] as const) onTime[s].push(acc[s].n ? acc[s].on / acc[s].n : null);
  }

  return {
    runId: opts.runId,
    expectedJobs: opts.expectedJobs,
    recordedJobs: records.length,
    arms: {
      [CONTROL_VALUE]: summarizeArm(
        CONTROL_VALUE,
        records.filter((r) => r.strategy === CONTROL_VALUE),
      ),
      [VARIANT_VALUE]: summarizeArm(
        VARIANT_VALUE,
        records.filter((r) => r.strategy === VARIANT_VALUE),
      ),
    } as Record<Strategy, ArmSummary>,
    seconds: Array.from({ length }, (_, i) => i),
    provider,
    parked,
    onTime,
    onTimeStepS: step,
    flagsmith: opts.flagsmith ?? null,
  };
}
