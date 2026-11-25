/**
 * The live dashboard page. One static HTML file with a small script that polls
 * /api/state once a second and draws plain SVG. No build step, no CDN.
 */
export const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pacing Wars live</title>
<style>
  :root { --ctl: #6d28d9; --var: #0f766e; --bad: #dc2626; --ink: #111827; --mute: #6b7280; --line: #e5e7eb; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 15px/1.45 system-ui, sans-serif; color: var(--ink); background: #f8fafc; }
  header { display: flex; flex-wrap: wrap; gap: 1rem; align-items: center; padding: .9rem 1.4rem; background: #0b1220; color: #f8fafc; }
  header h1 { font-size: 1.15rem; margin: 0; }
  header .hyp { color: #cbd5e1; font-size: .85rem; flex: 1 1 380px; }
  select, button { font: inherit; padding: .3rem .6rem; border-radius: 6px; border: 1px solid #94a3b8; }
  main { padding: 1rem 1.4rem 2rem; display: grid; gap: 1rem; grid-template-columns: repeat(auto-fit, minmax(330px, 1fr)); }
  .card { background: #fff; border: 1px solid var(--line); border-radius: 10px; padding: .9rem 1rem; }
  .wide { grid-column: 1 / -1; }
  .card h2 { font-size: .95rem; margin: 0 0 .5rem; }
  .arm h2 .dot { display: inline-block; width: .7rem; height: .7rem; border-radius: 50%; margin-right: .4rem; }
  .big { font-size: 2.2rem; font-weight: 700; line-height: 1.1; }
  .kpis { display: grid; grid-template-columns: repeat(3, 1fr); gap: .4rem .8rem; margin-top: .6rem; }
  .kpis div span { display: block; color: var(--mute); font-size: .78rem; }
  .kpis div b { font-size: 1.05rem; }
  .mute { color: var(--mute); }
  .bar { height: 8px; background: var(--line); border-radius: 4px; overflow: hidden; margin-top: .4rem; }
  .bar i { display: block; height: 100%; background: #334155; width: 0; transition: width .4s; }
  .pill { display: inline-block; padding: .1rem .55rem; border-radius: 999px; font-size: .8rem; font-weight: 600; }
  .on { background: #fee2e2; color: #991b1b; } .off { background: #dcfce7; color: #166534; } .unk { background: #e5e7eb; color: #374151; }
  svg { width: 100%; height: auto; display: block; }
  svg text { font-size: 11px; fill: var(--mute); }
  .legend { font-size: .8rem; color: var(--mute); }
  .legend i { display: inline-block; width: .8rem; height: .25rem; vertical-align: middle; margin: 0 .3rem 0 .7rem; }
  .row { display: flex; gap: .6rem; align-items: center; flex-wrap: wrap; }
</style>
</head>
<body>
<header>
  <h1>Pacing Wars, live</h1>
  <div class="hyp">Each customer is a Flagsmith identity. The flag <code>llm_call_strategy</code> gives it jitter retry (A) or token pacing (B). Same traffic, own rate limit per customer.</div>
  <label>Run <select id="run"></select></label>
</header>
<main>
  <section class="card wide">
    <div class="row">
      <h2 style="margin:0">Progress</h2><span id="progress" class="mute"></span>
    </div>
    <div class="bar"><i id="progressBar"></i></div>
  </section>

  <section class="card arm" id="arm-full_jitter_retry">
    <h2><span class="dot" style="background:var(--ctl)"></span>A: full_jitter_retry (control)</h2>
    <div class="big" data-k="onTime">-</div><div class="mute">of jobs done within 60 s (mean per customer). <b data-k="total429" style="color:var(--bad)">0</b> 429s so far</div>
    <div class="kpis">
      <div><span>429s per job</span><b data-k="r429">-</b></div>
      <div><span>gave up</span><b data-k="failed">-</b></div>
      <div><span>p95 latency</span><b data-k="p95">-</b></div>
      <div><span>customers</span><b data-k="customers">-</b></div>
      <div><span>jobs done</span><b data-k="jobs">-</b></div>
      <div><span>provider calls</span><b data-k="calls">-</b></div>
    </div>
  </section>

  <section class="card arm" id="arm-token_pacing">
    <h2><span class="dot" style="background:var(--var)"></span>B: token_pacing</h2>
    <div class="big" data-k="onTime">-</div><div class="mute">of jobs done within 60 s (mean per customer). <b data-k="total429" style="color:var(--bad)">0</b> 429s so far</div>
    <div class="kpis">
      <div><span>429s per job</span><b data-k="r429">-</b></div>
      <div><span>gave up</span><b data-k="failed">-</b></div>
      <div><span>p95 latency</span><b data-k="p95">-</b></div>
      <div><span>customers</span><b data-k="customers">-</b></div>
      <div><span>jobs done</span><b data-k="jobs">-</b></div>
      <div><span>provider calls</span><b data-k="calls">-</b></div>
    </div>
  </section>

  <section class="card">
    <h2>Flagsmith</h2>
    <div class="row">Kill switch <code>llm_jobs_paused</code> <span id="kill" class="pill unk">unknown</span>
      <button id="killOn" hidden>Pause all LLM calls</button><button id="killOff" hidden>Resume</button></div>
    <p id="experiment" class="mute">Experiment: unknown</p>
    <p id="primary" class="mute">Flagsmith results: not computed yet (needs 50 customers per variant and a refresh).</p>
  </section>

  <section class="card wide">
    <h2>Provider answers per second</h2>
    <div class="legend"><i style="background:var(--ctl)"></i>A accepted <i style="background:var(--var)"></i>B accepted <i style="background:var(--bad)"></i>429 rejected <i style="background:#94a3b8"></i>jobs held by the kill switch</div>
    <div class="row" style="align-items:stretch">
      <div style="flex:1 1 420px"><div class="mute">A: jitter retry</div><svg id="chartA" viewBox="0 0 600 180"></svg></div>
      <div style="flex:1 1 420px"><div class="mute">B: token pacing</div><svg id="chartB" viewBox="0 0 600 180"></svg></div>
    </div>
  </section>

  <section class="card wide">
    <h2>Share of finished jobs done within 60 s, so far</h2>
    <svg id="chartOnTime" viewBox="0 0 1200 200"></svg>
  </section>
</main>
<script>
const A = 'full_jitter_retry', B = 'token_pacing';
const $ = (id) => document.getElementById(id);
const pct = (x) => (x == null || !isFinite(x) ? '-' : (x * 100).toFixed(1) + '%');
const num = (x, d = 2) => (x == null || !isFinite(x) ? '-' : x.toFixed(d));
let current = new URLSearchParams(location.search).get('run');

async function loadRuns() {
  const runs = await (await fetch('/api/runs')).json();
  const sel = $('run');
  sel.replaceChildren(...runs.map((r) => Object.assign(document.createElement('option'), { value: r, textContent: r })));
  if (!current || !runs.includes(current)) current = runs[0] || null;
  if (current) sel.value = current;
}
$('run').addEventListener('change', (e) => { current = e.target.value; history.replaceState(null, '', '?run=' + encodeURIComponent(current)); tick(); });

function path(values, x, y) {
  return values.map((v, i) => (v == null ? null : (i ? 'L' : 'M') + x(i).toFixed(1) + ',' + y(v).toFixed(1))).filter(Boolean).join(' ').replace(/^L/, 'M');
}
function el(tag, attrs) { const e = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const k in attrs) e.setAttribute(k, attrs[k]); return e; }

function drawProvider(svg, arm, parked, maxY, color) {
  const w = 600, h = 180, l = 34, b = 160, t = 8;
  const n = Math.max(arm.ok.length, 2);
  const x = (i) => l + (i / (n - 1)) * (w - l - 6);
  const y = (v) => b - (v / maxY) * (b - t);
  const nodes = [el('line', { x1: l, y1: b, x2: w, y2: b, stroke: '#cbd5e1' })];
  for (const v of [0, maxY / 2, maxY]) { const tx = el('text', { x: 2, y: y(v) + 4 }); tx.textContent = Math.round(v); nodes.push(tx); }
  parked.forEach((p, i) => { if (p > 0) nodes.push(el('rect', { x: x(i) - 1, y: t, width: Math.max(2, (w - l) / n), height: b - t, fill: '#e2e8f0' })); });
  const area = path(arm.rateLimited, x, y);
  if (area) nodes.push(el('path', { d: area + ' L' + x(arm.rateLimited.length - 1).toFixed(1) + ',' + b + ' L' + x(0).toFixed(1) + ',' + b + ' Z', fill: 'var(--bad)', 'fill-opacity': 0.35, stroke: 'var(--bad)', 'stroke-width': 1.5 }));
  nodes.push(el('path', { d: path(arm.ok, x, y), fill: 'none', stroke: color, 'stroke-width': 2 }));
  const tx = el('text', { x: w - 60, y: b + 16 }); tx.textContent = (n - 1) + ' s'; nodes.push(tx);
  svg.replaceChildren(...nodes);
}

function drawOnTime(svg, s) {
  const w = 1200, h = 200, l = 40, b = 175, t = 8;
  const n = Math.max(s.onTime.t.length, 2);
  const x = (i) => l + (i / (n - 1)) * (w - l - 10);
  const y = (v) => b - v * (b - t);
  const nodes = [el('line', { x1: l, y1: b, x2: w, y2: b, stroke: '#cbd5e1' })];
  for (const v of [0, 0.5, 1]) { const tx = el('text', { x: 4, y: y(v) + 4 }); tx.textContent = v * 100 + '%'; nodes.push(tx); nodes.push(el('line', { x1: l, y1: y(v), x2: w, y2: y(v), stroke: '#f1f5f9' })); }
  nodes.push(el('path', { d: path(s.onTime[A], x, y), fill: 'none', stroke: 'var(--ctl)', 'stroke-width': 2.5 }));
  nodes.push(el('path', { d: path(s.onTime[B], x, y), fill: 'none', stroke: 'var(--var)', 'stroke-width': 2.5 }));
  svg.replaceChildren(...nodes);
}

function fillArm(id, a, series) {
  const root = $('arm-' + id);
  const set = (k, v) => (root.querySelector('[data-k="' + k + '"]').textContent = v);
  set('total429', series.rateLimited.reduce((x, y) => x + y, 0));
  set('onTime', pct(a.onTimeRate)); set('r429', num(a.rateLimitedPerJob)); set('failed', a.failedJobs);
  set('p95', isFinite(a.latencyP95s) ? num(a.latencyP95s, 1) + ' s' : '-'); set('customers', a.customers); set('jobs', a.jobs); set('calls', a.providerRequests);
}

function fillFlagsmith(f) {
  const kill = $('kill');
  const state = f ? f.killSwitchOn : null;
  kill.className = 'pill ' + (state == null ? 'unk' : state ? 'on' : 'off');
  kill.textContent = state == null ? 'unknown' : state ? 'ON: calls paused' : 'off';
  $('killOn').hidden = !(f && f.canControl && state === false);
  $('killOff').hidden = !(f && f.canControl && state === true);
  const e = f && f.experiment;
  $('experiment').textContent = e ? 'Experiment "' + (e.name || '') + '": ' + e.status + (e.rolloutDecision ? ', rolled out: ' + e.rolloutDecision : '') : 'Experiment: start the dashboard with FLAGSMITH_ADMIN_TOKEN to see it here.';
  const p = f && f.primary;
  $('primary').textContent = p ? 'Flagsmith, jobs done within 60 s: lift ' + (p.lift * 100).toFixed(1) + '% (95% credible interval ' + (p.ciLow * 100).toFixed(1) + '% to ' + (p.ciHigh * 100).toFixed(1) + '%), chance token_pacing wins ' + (p.chanceToWin > 0.999 ? 'over 99.9%' : (p.chanceToWin * 100).toFixed(1) + '%') + '.' : 'Flagsmith results: not computed yet (needs 50 customers per variant and a refresh).';
}

async function kill(on) {
  await fetch('/api/kill', { method: 'POST', headers: { 'content-type': 'application/json', 'x-pacing-wars': '1' }, body: JSON.stringify({ on }) });
  tick();
}
$('killOn').onclick = () => kill(true);
$('killOff').onclick = () => kill(false);

async function tick() {
  if (!current) { await loadRuns(); if (!current) return; }
  const res = await fetch('/api/state?run=' + encodeURIComponent(current));
  if (!res.ok) return;
  const s = await res.json();
  $('progress').textContent = s.recordedJobs + ' of ' + s.expectedJobs + ' jobs recorded';
  $('progressBar').style.width = Math.min(100, (100 * s.recordedJobs) / Math.max(1, s.expectedJobs)) + '%';
  fillArm(A, s.arms[A], s.provider[A]); fillArm(B, s.arms[B], s.provider[B]);
  const maxY = Math.max(5, ...s.provider[A].ok, ...s.provider[A].rateLimited, ...s.provider[B].ok, ...s.provider[B].rateLimited);
  drawProvider($('chartA'), s.provider[A], s.parked, maxY, 'var(--ctl)');
  drawProvider($('chartB'), s.provider[B], s.parked, maxY, 'var(--var)');
  drawOnTime($('chartOnTime'), s);
  fillFlagsmith(s.flagsmith);
}
loadRuns().then(tick);
setInterval(tick, 1000);
setInterval(loadRuns, 10000);
</script>
</body>
</html>
`;
