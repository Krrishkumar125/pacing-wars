/**
 * Renders the results page: plain HTML, no scripts, readable on a phone.
 * The explanation is written from the numbers, including when the variant
 * loses or the result is unclear.
 */
import { CONTROL_VALUE, HYPOTHESIS, VARIANT_KEY, VARIANT_VALUE } from '../experiment.js';
import type { Analysis, MetricCheck } from './analysis.js';
import type { BandRow } from './breakdown.js';
import { variantMean, type FlagsmithResults, type MetricResult } from './flagsmithResults.js';
import type { ArmSummary, RunSummary } from './stats.js';

export interface ReportInput {
  summary: RunSummary;
  expectedJobs: number;
  flagsmith?: FlagsmithResults;
  metricIds?: { onTime: number; rateLimited: number; latency: number };
  /** Second opinion, sample ratio and load breakdown from the job log. */
  analysis?: Analysis;
  generatedAt: Date;
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
/** Never print a probability as a flat 100% or 0%: the model is never that sure. */
const chance = (x: number) => (x > 0.999 ? 'over 99.9%' : x < 0.001 ? 'under 0.1%' : pct(x));
const num = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : 'n/a');
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export type Verdict = 'variant_wins' | 'control_wins' | 'unclear' | 'not_enough_data';

/** Ship only on a clear primary win that does not break the guardrail. */
export function verdict(primary?: MetricResult, guardrail?: MetricResult): Verdict {
  const inf = primary?.inference[VARIANT_KEY];
  if (!inf) return 'not_enough_data';
  const guard = guardrail?.inference[VARIANT_KEY];
  const guardBroken = guard ? guard.ci_low > 0 : false; // 429s per job clearly went up
  if (inf.chance_to_win >= 0.95 && !guardBroken) return 'variant_wins';
  if (inf.chance_to_win <= 0.05) return 'control_wins';
  return 'unclear';
}

export function explain(input: ReportInput): string[] {
  const { summary } = input;
  const a = summary.arms[CONTROL_VALUE];
  const b = summary.arms[VARIANT_VALUE];
  const primary = input.flagsmith?.metrics.find((m) => m.metric_id === input.metricIds?.onTime);
  const guard = input.flagsmith?.metrics.find((m) => m.metric_id === input.metricIds?.rateLimited);
  const v = verdict(primary, guard);
  const out: string[] = [];
  const diff = summary.onTimeDiffPoints;

  out.push(
    `Customers on token pacing finished ${pct(b.onTimeRate)} of their jobs within 60 seconds, against ${pct(a.onTimeRate)} for customers on jitter retry (${diff >= 0 ? '+' : ''}${num(diff, 1)} points).`,
  );
  out.push(
    `Pacing got ${num(b.rateLimitedPerJob)} 429s per job, jitter retry got ${num(a.rateLimitedPerJob)}. In total the provider saw ${b.providerRequests} requests for ${b.jobs} paced jobs and ${a.providerRequests} for ${a.jobs} retried jobs.`,
  );
  if (v === 'variant_wins') {
    out.push(
      `Flagsmith gives token pacing a ${chance(primary!.inference[VARIANT_KEY]!.chance_to_win)} chance to beat the control on the primary metric, and the guardrail held. That clears the 95% bar set before the run, so the decision rule says: roll token pacing out to everyone with the same flag.`,
    );
  } else if (v === 'control_wins') {
    out.push(
      `Flagsmith puts the chance that token pacing beats the control at only ${chance(primary!.inference[VARIANT_KEY]!.chance_to_win)}. The hypothesis was wrong for this workload, and the control stays.`,
    );
  } else if (v === 'unclear') {
    out.push(
      `Flagsmith's chance to win is ${chance(primary!.inference[VARIANT_KEY]!.chance_to_win)}, short of the 95% bar set before the run. The honest answer is "no clear winner yet", so nothing was rolled out.`,
    );
  } else {
    out.push('Flagsmith has not computed results for this run yet (it needs at least 50 customers per variant).');
  }
  out.push(
    `Why the trade off exists: pacing never sends a call the budget cannot take, so it wastes no requests, but a job can wait in line before it is sent. Retrying sends right away and gets lucky on small bursts, but on big bursts every rejected call still uses up part of the per-minute limit, so it keeps the limit full of failures. Median latency was ${num(b.latencyP50s, 1)} s with pacing and ${num(a.latencyP50s, 1)} s with retry; the 95th percentile was ${num(b.latencyP95s, 1)} s and ${num(a.latencyP95s, 1)} s.`,
  );
  const bands = input.analysis?.bands.filter((r) => Number.isFinite(r.diffPoints));
  if (bands && bands.length >= 2) {
    const first = bands[0]!;
    const last = bands[bands.length - 1]!;
    out.push(
      `Split by load: for customers whose busiest minute ${first.band.max <= 1 ? 'fits inside their limit' : `is ${first.band.label.toLowerCase()}`}, the gap is ${num(first.diffPoints, 1)} points; for customers far over their limit it is ${num(last.diffPoints, 1)} points.`,
    );
  }
  if (b.failedJobs || a.failedJobs) {
    out.push(
      `Jobs that gave up: ${a.failedJobs} on jitter retry, ${b.failedJobs} on token pacing. They count as not done within 60 seconds.`,
    );
  }
  return out;
}

const armRow = (label: string, s: ArmSummary) => `
      <tr><th scope="row">${label}</th><td>${s.customers}</td><td>${s.jobs}</td><td>${pct(s.onTimeRate)}</td><td>${num(s.rateLimitedPerJob)}</td><td>${num(s.latencyP50s, 1)} s</td><td>${num(s.latencyP95s, 1)} s</td><td>${s.failedJobs}</td></tr>`;

function metricRow(name: string, m: MetricResult | undefined): string {
  const inf = m?.inference[VARIANT_KEY];
  if (!m || !inf) return `<tr><th scope="row">${name}</th><td colspan="3">collecting data</td></tr>`;
  return `<tr><th scope="row">${name}</th><td>${inf.lift >= 0 ? '+' : ''}${pct(inf.lift)}</td><td>${pct(inf.ci_low)} to ${pct(inf.ci_high)}</td><td>${chance(inf.chance_to_win)}</td></tr>`;
}

const signed = (x: number, d = 1) => `${x >= 0 ? '+' : ''}${num(x, d)}`;

function checkRow(name: string, scale: number, unit: string, c: MetricCheck): string {
  if (!c.welch || !c.bootstrap) return `<tr><th scope="row">${name}</th><td colspan="3">not enough customers</td></tr>`;
  const w = c.welch;
  const b = c.bootstrap;
  const iv = (lo: number, hi: number) => `${signed(lo * scale, 2)} to ${signed(hi * scale, 2)}${unit}`;
  return `<tr><th scope="row">${name}</th><td>${signed(w.diff * scale, 2)}${unit}</td><td>${iv(w.low, w.high)}</td><td>${iv(b.low, b.high)}</td></tr>`;
}

/** Grouped bars: on time rate per arm inside each load band. Inline SVG, no scripts. */
export function bandChart(rows: BandRow[]): string {
  const w = 640;
  const h = 240;
  const top = 20;
  const base = h - 50;
  const groupW = (w - 40) / rows.length;
  const barW = Math.min(70, groupW / 3);
  const y = (v: number) => base - (Number.isFinite(v) ? v : 0) * (base - top);
  const bars = rows
    .map((r, i) => {
      const x0 = 40 + i * groupW + groupW / 2 - barW - 4;
      const a = r.arms[CONTROL_VALUE].onTimeRate;
      const b = r.arms[VARIANT_VALUE].onTimeRate;
      const bar = (x: number, v: number, cls: string) =>
        `<rect class="${cls}" x="${x.toFixed(1)}" y="${y(v).toFixed(1)}" width="${barW.toFixed(1)}" height="${(base - y(v)).toFixed(1)}"/>` +
        `<text x="${(x + barW / 2).toFixed(1)}" y="${(y(v) - 4).toFixed(1)}" text-anchor="middle">${Number.isFinite(v) ? pct(v) : 'n/a'}</text>`;
      const label = esc(r.band.label.replace(/ \(.*\)$/, ''));
      const sub = esc(r.band.label.match(/\((.*)\)$/)?.[1] ?? '');
      return (
        bar(x0, a, 'ctl') +
        bar(x0 + barW + 8, b, 'var') +
        `<text x="${(x0 + barW + 4).toFixed(1)}" y="${base + 18}" text-anchor="middle">${label}</text>` +
        `<text class="muted" x="${(x0 + barW + 4).toFixed(1)}" y="${base + 34}" text-anchor="middle">${sub}, ${r.arms[CONTROL_VALUE].customers} vs ${r.arms[VARIANT_VALUE].customers} customers</text>`
      );
    })
    .join('');
  return `<svg class="chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="Jobs done within 60 seconds by load band">
  <line x1="40" y1="${base}" x2="${w}" y2="${base}" stroke="#999"/>
  ${bars}
</svg>
<p class="legend"><span class="sw ctl"></span> full_jitter_retry (control) <span class="sw var"></span> token_pacing</p>`;
}

function analysisSection(a: Analysis, flagsmithSrm: number | null | undefined): string {
  const split = a.split;
  const srmText = split.mismatch
    ? `<p class="warn">The split looks broken: ${split.control} vs ${split.variant} customers (chi square p = ${split.pValue.toExponential(1)}). Treat the result with suspicion.</p>`
    : `<p>Split: ${split.control} customers on the control and ${split.variant} on the variant. A chi square test against the planned 50/50 gives p = ${num(split.pValue, 2)}, so the split looks healthy${flagsmithSrm != null ? ` (Flagsmith's own sample ratio check: p = ${num(flagsmithSrm, 2)})` : ''}.</p>`;
  return `<h2>Where the difference comes from</h2>
<p>Customers grouped by their busiest minute, as a multiple of their own rate limit. If the hypothesis is right, the arms should tie when a burst fits in one minute and pull apart above that.</p>
${bandChart(a.bands)}
<table>
  <thead><tr><th>Peak load</th><th>Customers (A / B)</th><th>A: jitter retry</th><th>B: token pacing</th><th>Gap</th></tr></thead>
  <tbody>${a.bands
    .map(
      (r) =>
        `<tr><th scope="row">${esc(r.band.label)}</th><td>${r.arms[CONTROL_VALUE].customers} / ${r.arms[VARIANT_VALUE].customers}</td><td>${Number.isFinite(r.arms[CONTROL_VALUE].onTimeRate) ? pct(r.arms[CONTROL_VALUE].onTimeRate) : 'n/a'}</td><td>${Number.isFinite(r.arms[VARIANT_VALUE].onTimeRate) ? pct(r.arms[VARIANT_VALUE].onTimeRate) : 'n/a'}</td><td>${Number.isFinite(r.diffPoints) ? signed(r.diffPoints) + ' pts' : 'n/a'}</td></tr>`,
    )
    .join('')}
  </tbody>
</table>
<h2>Second opinion from the job log</h2>
<p>The same comparison without Flagsmith's engine: one value per customer, a Welch 95% confidence interval and a bootstrap 95% interval (4,000 resamples, fixed seed). If both exclude zero on the same side as Flagsmith's credible interval, the result does not depend on the stats method.</p>
<table>
  <thead><tr><th>Metric (B minus A)</th><th>Difference</th><th>Welch 95% CI</th><th>Bootstrap 95% CI</th></tr></thead>
  <tbody>
  ${checkRow('Jobs done within 60 s', 100, ' pts', a.onTime)}
  ${checkRow('429s per job', 1, '', a.rateLimited)}
  </tbody>
</table>
${srmText}`;
}

/**
 * Do Flagsmith's numbers match our job log? Flagsmith's per variant mean is
 * sum / n over identities; ours is the mean over customers of their own rate.
 */
export function agreementRows(input: ReportInput): string {
  const m = input.flagsmith?.metrics.find((x) => x.metric_id === input.metricIds?.onTime);
  if (!m) return '';
  const row = (label: string, ours: number, key: string, n: number) => {
    const theirs = variantMean(m, key);
    const nTheirs = m.variants[key]?.n;
    return `<tr><th scope="row">${label}</th><td>${pct(ours)} (${n})</td><td>${theirs === undefined ? 'n/a' : `${pct(theirs)} (${nTheirs})`}</td></tr>`;
  };
  const a = input.summary.arms[CONTROL_VALUE];
  const b = input.summary.arms[VARIANT_VALUE];
  return `<h3>Do the numbers agree?</h3>
<table>
  <thead><tr><th>Jobs done within 60 s</th><th>Job log (customers)</th><th>Flagsmith sum / n (identities)</th></tr></thead>
  <tbody>${row('A: control', a.onTimeRate, 'control', a.customers)}${row('B: token_pacing', b.onTimeRate, VARIANT_KEY, b.customers)}</tbody>
</table>`;
}

export function renderHtml(input: ReportInput): string {
  const { summary } = input;
  const ids = input.metricIds;
  const find = (id?: number) => input.flagsmith?.metrics.find((m) => m.metric_id === id);
  const complete = summary.jobs >= input.expectedJobs;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pacing Wars results: ${esc(summary.runId)}</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 860px; margin: 2rem auto; padding: 0 1rem; color: #1b1b1b; }
  h1 { font-size: 1.6rem; margin-bottom: .2rem; }
  .sub { color: #555; margin-top: 0; }
  table { border-collapse: collapse; width: 100%; margin: 1rem 0; font-size: .95rem; }
  th, td { border-bottom: 1px solid #ddd; padding: .45rem .5rem; text-align: right; }
  th:first-child, td:first-child { text-align: left; }
  .note { background: #f6f6f6; border-left: 4px solid #999; padding: .6rem .9rem; }
  .warn { background: #fff4e5; border-left: 4px solid #e69500; padding: .6rem .9rem; }
  code { background: #f0f0f0; padding: 0 .25rem; }
  .chart { width: 100%; height: auto; font-size: 12px; }
  .chart .ctl, .sw.ctl { fill: #6d28d9; background: #6d28d9; }
  .chart .var, .sw.var { fill: #0f766e; background: #0f766e; }
  .chart .muted { fill: #666; font-size: 11px; }
  .legend { font-size: .9rem; color: #444; }
  .sw { display: inline-block; width: .9rem; height: .9rem; vertical-align: -2px; margin: 0 .3rem 0 .8rem; }
</style>
</head>
<body>
<h1>Pacing Wars: jitter retry vs token pacing</h1>
<p class="sub">Run <code>${esc(summary.runId)}</code>, ${summary.jobs} jobs, generated ${esc(input.generatedAt.toISOString())}</p>
${complete ? '' : `<p class="warn">Only ${summary.jobs} of ${input.expectedJobs} jobs are recorded. Numbers below are partial and biased toward fast jobs.</p>`}
<h2>Hypothesis</h2>
<p>${esc(HYPOTHESIS)}</p>
<h2>What happened</h2>
${explain(input)
  .map((p) => `<p>${esc(p)}</p>`)
  .join('\n')}
<h2>Per arm (from the job log)</h2>
<table>
  <thead><tr><th>Arm</th><th>Customers</th><th>Jobs</th><th>Done in 60 s</th><th>429s per job</th><th>p50</th><th>p95</th><th>Gave up</th></tr></thead>
  <tbody>${armRow('A: full_jitter_retry (control)', summary.arms[CONTROL_VALUE])}${armRow('B: token_pacing', summary.arms[VARIANT_VALUE])}
  </tbody>
</table>
<p class="note">Rates are averaged per customer first, then across customers, which is how Flagsmith aggregates a Mean metric.</p>
<h2>Flagsmith Experimentation (token_pacing vs control)</h2>
<table>
  <thead><tr><th>Metric</th><th>Lift</th><th>95% credible interval</th><th>Chance to win</th></tr></thead>
  <tbody>
  ${metricRow('Jobs done within 60 s (primary)', find(ids?.onTime))}
  ${metricRow('429s per job (guardrail, lower is better)', find(ids?.rateLimited))}
  ${metricRow('Job latency in seconds (lower is better)', find(ids?.latency))}
  </tbody>
</table>
<p class="note">For "lower is better" metrics, Flagsmith's chance to win already accounts for the direction.</p>
${agreementRows(input)}
${input.analysis ? analysisSection(input.analysis, input.flagsmith?.srm_p_value) : ''}
<h2>Limits of this test</h2>
<ul>
  <li>Traffic is simulated: 300+ customers with seeded bursts, against a fake provider that copies OpenAI style limits (requests and tokens per minute, max_tokens charged up front, rejected requests counted). Real providers differ in detail.</li>
  <li>Each customer has its own rate limit, so the two arms never compete for one budget. With one shared key, retry storms from one arm would also slow the other.</li>
  <li>The result depends on burst size. Bursts that fit inside one minute of budget finish on time with either strategy; the difference comes from bursts that do not.</li>
  <li>One run on one machine. The seed, the code and the Flagsmith setup are in the repo, so anyone can run it again.</li>
</ul>
</body>
</html>
`;
}
