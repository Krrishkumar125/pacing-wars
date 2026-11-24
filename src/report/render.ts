/**
 * Renders the results page: plain HTML, no scripts, readable on a phone.
 * The explanation is written from the numbers, including when the variant
 * loses or the result is unclear.
 */
import { CONTROL_VALUE, HYPOTHESIS, VARIANT_KEY, VARIANT_VALUE } from '../experiment.js';
import type { FlagsmithResults, MetricResult } from './flagsmithResults.js';
import type { ArmSummary, RunSummary } from './stats.js';

export interface ReportInput {
  summary: RunSummary;
  expectedJobs: number;
  flagsmith?: FlagsmithResults;
  metricIds?: { onTime: number; rateLimited: number; latency: number };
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
