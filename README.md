# Pacing Wars

[![CI](https://github.com/Krrishkumar125/pacing-wars/actions/workflows/ci.yml/badge.svg)](https://github.com/Krrishkumar125/pacing-wars/actions/workflows/ci.yml)

An A/B test, run with Flagsmith Experimentation, on a question backend teams argue about:
when your LLM jobs hit a provider rate limit, should you **retry on 429 with full jitter**, or **pace calls on the client** so you never send what the limit cannot take?

Built for Toggle Wars (Flagsmith x WeMakeDevs), Track 1: Test Something Real.

![Live dashboard at the end of run-1: jitter retry keeps the provider busy with 429s for minutes while token pacing sends only what fits](docs/img/dashboard.png)

_The live dashboard at the end of the primary run (320 customers, 9,545 jobs). Left: customers on jitter retry. Their 429s (red) keep filling the per minute limit long after each burst, so accepted calls (purple) fade out. Right: customers on token pacing never get a 429. Top right: Flagsmith's result and the completed experiment, rolled out to the variant._

## Why this matters

Every product that calls an LLM API on behalf of many customers queues jobs and hits rate limits. The default advice is "retry with exponential backoff and jitter". But [OpenAI's own guide](https://developers.openai.com/cookbook/examples/how_to_handle_rate_limits) warns that "unsuccessful requests contribute to your per-minute limit, so continuously resending a request won't work". If that is true, retries can make a burst worse, not better. Pacing on the client avoids the 429s, but makes jobs wait in line, and latency counts.

Nobody wants to settle this by arguing. So this repo puts both strategies behind one Flagsmith flag, splits customers between them, and lets the numbers decide.

## The experiment

|                |                                                                                                                                                                                                                                |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Hypothesis     | When a customer sends a burst of LLM jobs bigger than its rate limit, client side token pacing finishes more jobs within 60 seconds than retrying on 429 with full jitter, and it cuts 429s per job.                           |
| Flag           | `llm_call_strategy`, multivariate. Control `full_jitter_retry`, variant `token_pacing`.                                                                                                                                        |
| Unit           | A customer (Flagsmith identity). Each customer keeps one strategy for the whole run.                                                                                                                                           |
| Primary metric | `job_done_within_60s`, **Mean**, one event per job with value 1 or 0. Higher is better.                                                                                                                                        |
| Guardrail      | `provider_429s_per_job`, Mean, number of 429 answers per job. Lower is better.                                                                                                                                                 |
| Extra          | `job_latency_seconds`, Mean, informational. Measured from enqueue, so waiting in line counts against pacing.                                                                                                                   |
| Traffic        | 320 simulated customers on three plans, sending seeded bursts of jobs. About 9,500 jobs per run.                                                                                                                               |
| Decision rule  | Ship `token_pacing` if Flagsmith's chance to win on the primary metric is at least 95% and the 429 guardrail did not get worse. Otherwise keep the control.                                                                    |
| Kill switch    | `llm_jobs_paused`. Turn it on and no worker sends another provider call after the next flag refresh (5 s), including jobs that are mid retry or waiting for budget. Jobs wait in the queue and continue when it is turned off. |

The full plan, including the checks done before reading the result and the smallest effect this design can detect, is written down before the primary run in [docs/PREREGISTRATION.md](docs/PREREGISTRATION.md).

Why a Mean metric and not an Occurrence metric: Flagsmith aggregates every metric per identity first. An Occurrence metric only asks "did this customer ever have an on time job", which is close to 100% in both arms. Sending 1 or 0 per job with a Mean metric compares each customer's on time rate, which is the thing we care about.

## Results

### Primary run: token pacing wins, and was rolled out

Run `run-1`, 29 Nov 2026: 320 customers, seed 42, 180 second spread, rejected requests counted, exactly as pre-registered. All 9,545 jobs were recorded once. Job log, summary and results page: [results/run-1](results/run-1).

|                                      | A: jitter retry (control) | B: token pacing |
| ------------------------------------ | ------------------------- | --------------- |
| Customers                            | 155                       | 165             |
| Jobs done within 60 s (per customer) | 86.1%                     | 97.7%           |
| 429s per job (per customer)          | 1.43                      | 0               |
| Jobs that gave up                    | 933 of 4,593              | 0 of 4,952      |
| Provider calls                       | 13,089                    | 4,952           |
| Median latency                       | 0.7 s                     | 0.8 s           |
| p95 latency                          | 276 s                     | 58 s            |

Flagsmith Experimentation (token_pacing vs control):

| Metric                                    | Lift   | 95% credible interval | Chance to win |
| ----------------------------------------- | ------ | --------------------- | ------------- |
| Jobs done within 60 s (primary)           | +13.6% | +9.2% to +17.9%       | over 99.9%    |
| 429s per job (guardrail, lower is better) | -100%  | -100% to -100%        | over 99.9%    |
| Job latency (lower is better)             | -76.4% | -84.1% to -68.8%      | over 99.9%    |

**Decision.** The pre-registered rule was: ship `token_pacing` if Flagsmith's chance to win on the primary metric is at least 95% and the 429 guardrail did not get worse. Both held, so the experiment was completed with `npm run experiment -- ship token_pacing`. The same flag now serves `token_pacing` to every customer, old and new, with no redeploy.

**Checks done before trusting it** (all on the results page):

- Flagsmith's per variant means match the job log exactly: 133.40 / 155 = 86.07% and 161.27 / 165 = 97.74%.
- Second opinion from the job log, one value per customer: difference +11.7 points, Welch 95% CI +8.3 to +15.0, bootstrap 95% CI +8.4 to +15.0.
- Sample ratio: 155 vs 165 customers against a planned 50/50, chi square p = 0.58. The split is healthy.
- Worker slots never limited either arm: peak 1,299 busy of 2,000.

**Where the gap comes from.** Customers grouped by their busiest minute, as a multiple of their own limit:

| Peak load                     | Customers (A / B) | A: jitter retry | B: token pacing | Gap       |
| ----------------------------- | ----------------- | --------------- | --------------- | --------- |
| Fits in a minute (up to 1.0x) | 44 / 49           | 100%            | 100%            | 0 pts     |
| A little over (1.0x to 1.4x)  | 38 / 35           | 98.6%           | 100%            | +1.4 pts  |
| Far over (above 1.4x)         | 73 / 81           | 71.1%           | 95.4%           | +24.2 pts |

That is the shape the hypothesis predicted: no difference when a burst fits, a large one when it does not. Retries are not the problem; retries that keep a full limit full are.

### Does the answer change if the provider does not count rejected requests?

Yes. Secondary run `sens-1`, in its own Flagsmith environment, same traffic, with `FAKE_LLM_COUNT_REJECTED=false` ([results/sens-1](results/sens-1)):

|                                      | A: jitter retry | B: token pacing |
| ------------------------------------ | --------------- | --------------- |
| Jobs done within 60 s (per customer) | 98.9%           | 97.8%           |
| 429s per job                         | 0.91            | 0               |
| Jobs that gave up                    | 35              | 0               |
| Provider calls                       | 10,932          | 4,948           |

Flagsmith gives token pacing only a 3.4% chance to win here (lift -1.1%, credible interval -2.3% to +0.1%), so under the same rule the control would stay. Pacing still removes every 429 and sends 55% fewer calls, but it does not finish more jobs on time.

**What this means for you:** if your provider counts failed requests against your limit, as [OpenAI documents](https://developers.openai.com/cookbook/examples/how_to_handle_rate_limits), pace on the client. If it does not, retry with full jitter is fine for getting jobs done, and pacing mainly saves calls and noise.

### Kill switch

In a separate short run (60 customers, its own environment, so run-1 was never paused), turning `llm_jobs_paused` on stopped new provider calls within 1.5 s, they stayed at zero for 25 s, and calls resumed about 4 s after the flag was turned off. Calls already in flight finished; nothing new was sent.

Every results page (`npm run report`) shows the Flagsmith numbers, the second opinion, the sample ratio check, the load breakdown and a plain verdict, including when the variant loses or the result is unclear.

## How it works

```mermaid
flowchart LR
  sim[Traffic generator<br/>320 seeded customers] -->|jobs| q[(BullMQ queue<br/>Redis)]
  q --> w[Workers]
  w -->|which strategy? paused?<br/>local evaluation, no request per job| fs[Flagsmith]
  w -->|A: retry on 429 with full jitter<br/>B: wait for budget, then send| api[Fake LLM API<br/>RPM and TPM per customer]
  w -->|exposure + 3 metric events per job| fs
  w -->|job log + per second counters| r[(Redis)]
  r --> dash[Live dashboard]
  fs -->|lift, credible interval, chance to win| dash
  r --> rep[Results page]
  fs --> rep
```

- **Fake LLM API** (`src/fake-llm`): an OpenAI shaped `/v1/chat/completions`. No model and no paid calls. Each customer key has its own requests per minute and tokens per minute limit. Like OpenAI, it charges `prompt + max_tokens` when it admits a request, counts rejected requests against the per minute limit, and answers 429 with `retry-after-ms`, `retry-after` and `x-ratelimit-*` headers.
- **Control, full jitter retry** (`src/strategies/fullJitterRetry.ts`): send now. On 429 wait `random(0, min(30 s, 0.5 s * 2^attempt))`, and at least as long as `retry-after`, then try again, up to 10 attempts. This is the AWS recommended backoff, so the control is a strong one.
- **Variant, token pacing** (`src/strategies/tokenPacing.ts`): [llm-pacer](https://www.npmjs.com/package/llm-pacer) keeps one token and request budget per customer in Redis, shared by every worker. A call waits until it fits, then goes out. If a 429 still slips through, the whole budget pauses for `retry-after`.
- **Worker** (`src/worker`): checks the kill switch, asks Flagsmith for the customer's strategy, runs the call, and records the outcome once (a Redis `SET NX` per job id guards against a stalled job being counted twice). It also counts every provider answer per second and per arm for the dashboard.
- **Live dashboard** (`src/dashboard`): one page, no build step. Shows both arms side by side, the 429 storm as it happens, Flagsmith's latest result and a button for the kill switch.
- **Results page** (`src/report`): plain HTML with no scripts, rebuilt from the saved job log at any time.

A walk through the code in the order a job moves through it is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## How Flagsmith is used

1. **Flags.** `llm_call_strategy` (multivariate) holds the two versions. `llm_jobs_paused` is the kill switch.
2. **Identities.** Every simulated customer is an identity, so the split is sticky per customer.
3. **Local evaluation.** Workers use the Node SDK with a server side key and `enableLocalEvaluation`. Flags are evaluated in memory and refreshed every 5 seconds, so there is no flag request per job. (On Flagsmith Cloud this also keeps you far under the free plan's monthly request limit.)
4. **Exposures.** The worker evaluates the flag, and the first time a customer's job actually runs with its strategy it calls `trackExposureEvent`.
5. **Events.** Every finished job sends `job_done_within_60s` (1 or 0), `provider_429s_per_job` and `job_latency_seconds` with `trackEvent`.
6. **Experiment.** `scripts/bootstrap-flagsmith.ts` creates the warehouse connection, the three Mean metrics and the experiment (100% of customers, 50/50 split) through the Flagsmith admin API. You can do the same by hand in the dashboard.
7. **Results.** Flagsmith's Bayesian engine gives lift, a credible interval and the chance to win for each metric. The live dashboard and the results page both show them, next to the numbers from the job log.
8. **Kill switch.** `npm run experiment -- kill on`, or the button on the live dashboard. Every worker stops sending within one refresh, without a deploy.
9. **Ship the winner.** `npm run experiment -- ship token_pacing` completes the experiment and serves the winner to everyone through the same flag. Workers pick it up on the next refresh.

## Run it

Needs Node 20+ and Docker. Nothing here costs money or needs an account outside your own machine.

```bash
npm install
docker compose up -d                      # Flagsmith on :8000 (open source, self hosted), Postgres, Redis on :6379
```

Open http://localhost:8000, create the first (admin) user and copy an API token from Account > Keys.

```bash
export FLAGSMITH_ADMIN_TOKEN=...          # never commit this
npm run bootstrap                         # flags, warehouse, metrics, experiment; writes .env.flagsmith
npm run experiment -- start
npm run demo                              # fake API + worker + live dashboard + 120 customers, then the results page
```

Open http://127.0.0.1:4020 while it runs. For the full size run:

```bash
SIM_CUSTOMERS=320 SIM_SPREAD_MS=180000 SIM_RUN_ID=run-1 npm run demo
npm run experiment -- refresh             # ask Flagsmith to recompute (at most every 5 minutes)
SIM_RUN_ID=run-1 npm run report           # writes results/run-1/index.html with Flagsmith's numbers
npm run experiment -- ship token_pacing   # only if the decision rule says so
```

For the secondary run, bootstrap a separate environment first so its data never mixes with run-1: `FLAGSMITH_ENV=Sensitivity npm run bootstrap`, `npm run experiment -- start`, then `FAKE_LLM_COUNT_REJECTED=false SIM_CUSTOMERS=320 SIM_SPREAD_MS=180000 SIM_RUN_ID=sens-1 npm run demo`.

Each piece can also run on its own (`npm run fake-llm`, `npm run worker`, `npm run dashboard`, `npm run simulate`), and you can run more than one worker. `npm run peek -- run-1` prints the job log summary so far.

Rebuild any committed results page without Redis or Flagsmith: `SIM_RUN_ID=run-1 REPORT_OFFLINE=1 npm run report`.

Self hosted Experimentation stores events in Flagsmith's own Postgres when the environment's warehouse is "Flagsmith database". The bootstrap script sets that up. Flagsmith's docs say this is meant for trying Experimentation out, not for production traffic.

## Tests

```bash
npm test             # unit tests, plus a Redis + BullMQ end to end test when Redis is running
npm run typecheck
```

CI runs the type check, the format check and every test (with a real Redis) on Node 22, then rebuilds the committed results pages from their job logs.

The Flagsmith test runs the worker's flag code against a real Flagsmith server. It turns the kill switch on and off, so it only runs when you opt in, and it refuses to run in an environment called `Experiment`:

```bash
FLAGSMITH_ENV=IntegrationTest npm run bootstrap && npm run experiment -- start
set -a; . ./.env.flagsmith; set +a
FLAGSMITH_IT=1 npm test
```

What each test proves is listed in [docs/TEST-PLAN.md](docs/TEST-PLAN.md).

## Limits

- Traffic is simulated. The fake provider copies the published behaviour of OpenAI style limits but is not a real provider.
- The result depends on rejected requests counting against the limit, as OpenAI documents. With that switched off, the win disappears (see above).
- Pacing only works as well as the client knows its own limits. In a small side probe (80 customers, not pre-registered) with the pacer set to 60% of the real limit (`PACER_HEADROOM=0.6`), its edge shrank to about +4 points with no clear winner. Setting it above the real limit (1.3) gave a few 429s but kept the win.
- Each customer has its own limit, so the two arms never share a budget. With one shared key the arms would interfere and an A/B split by customer would not be fair.
- One machine, one seed per run. Change `SIM_SEED` to try other workloads.

## License

MIT
