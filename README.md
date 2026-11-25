# Pacing Wars

An A/B test, run with Flagsmith Experimentation, on a question backend teams argue about:
when your LLM jobs hit a provider rate limit, should you **retry on 429 with full jitter**, or **pace calls on the client** so you never send what the limit cannot take?

Built for Toggle Wars (Flagsmith x WeMakeDevs), Track 1: Test Something Real.

## The experiment

|                |                                                                                                                                                                                                                                |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Hypothesis     | When a customer sends a burst of LLM jobs bigger than its rate limit, client side token pacing finishes more jobs within 60 seconds than retrying on 429 with full jitter, and it cuts 429s per job.                           |
| Flag           | `llm_call_strategy`, multivariate. Control `full_jitter_retry`, variant `token_pacing`.                                                                                                                                        |
| Unit           | A customer (Flagsmith identity). Each customer keeps one strategy for the whole run.                                                                                                                                           |
| Primary metric | `job_done_within_60s`, **Mean**, one event per job with value 1 or 0. Higher is better.                                                                                                                                        |
| Guardrail      | `provider_429s_per_job`, Mean, number of 429 answers per job. Lower is better.                                                                                                                                                 |
| Extra          | `job_latency_seconds`, Mean, informational.                                                                                                                                                                                    |
| Traffic        | 320 simulated customers on three plans, sending seeded bursts of jobs. About 9,500 jobs per run.                                                                                                                               |
| Decision rule  | Ship `token_pacing` if Flagsmith's chance to win on the primary metric is at least 95% and the 429 guardrail did not get worse. Otherwise keep the control.                                                                    |
| Kill switch    | `llm_jobs_paused`. Turn it on and no worker sends another provider call after the next flag refresh (5 s), including jobs that are mid retry or waiting for budget. Jobs wait in the queue and continue when it is turned off. |

Why a Mean metric and not an Occurrence metric: Flagsmith aggregates every metric per identity first. An Occurrence metric only asks "did this customer ever have an on time job", which is close to 100% in both arms. Sending 1 or 0 per job with a Mean metric compares each customer's on time rate, which is the thing we care about.

## How it works

```
 traffic generator ──► BullMQ queue (Redis) ──► workers ──► fake LLM API (per customer RPM + TPM limits)
                                                  │
                         Flagsmith (local eval) ◄─┤  which strategy? kill switch on?
                         Flagsmith events API  ◄──┘  exposure + 3 metric events per job
```

- **Fake LLM API** (`src/fake-llm`): an OpenAI shaped `/v1/chat/completions`. No model and no paid calls. Each customer key has its own requests per minute and tokens per minute limit. Like OpenAI, it charges `prompt + max_tokens` when it admits a request, counts rejected requests against the per minute limit, and answers 429 with `retry-after-ms`, `retry-after` and `x-ratelimit-*` headers.
- **Control, full jitter retry** (`src/strategies/fullJitterRetry.ts`): send now. On 429 wait `random(0, min(30 s, 0.5 s * 2^attempt))`, and at least as long as `retry-after`, then try again, up to 10 attempts.
- **Variant, token pacing** (`src/strategies/tokenPacing.ts`): [llm-pacer](https://www.npmjs.com/package/llm-pacer) keeps one token and request budget per customer in Redis, shared by every worker. A call waits until it fits, then goes out. If a 429 still slips through, the whole budget pauses for `retry-after`.
- **Worker** (`src/worker`): checks the kill switch, asks Flagsmith for the customer's strategy, runs the call, and records the outcome once (a Redis `SET NX` per job id guards against a stalled job being counted twice).
- **Latency counts queue wait.** It is measured from when the job was enqueued, so pacing pays for every second a job waits for budget.

## How Flagsmith is used

1. **Flags.** `llm_call_strategy` (multivariate) holds the two versions. `llm_jobs_paused` is the kill switch.
2. **Identities.** Every simulated customer is an identity, so the split is sticky per customer.
3. **Local evaluation.** Workers use the Node SDK with a server side key and `enableLocalEvaluation`. Flags are evaluated in memory and refreshed every 5 seconds, so there is no flag request per job. (On Flagsmith Cloud this also keeps you far under the free plan's monthly request limit.)
4. **Exposures.** The worker evaluates the flag, and the first time a customer's job actually runs with its strategy it calls `trackExposureEvent`.
5. **Events.** Every finished job sends `job_done_within_60s` (1 or 0), `provider_429s_per_job` and `job_latency_seconds` with `trackEvent`.
6. **Experiment.** `scripts/bootstrap-flagsmith.ts` creates the warehouse connection, the three Mean metrics and the experiment (100% of customers, 50/50 split) through the Flagsmith admin API. You can do the same by hand in the dashboard.
7. **Results.** Flagsmith's Bayesian engine gives lift, a credible interval and the chance to win for each metric. `npm run report` puts them next to the numbers from the job log.
8. **Ship the winner.** `npm run experiment -- ship token_pacing` completes the experiment and serves the winner to everyone through the same flag. Workers pick it up on the next refresh.

## Run it

Needs Node 20+ and Docker.

```bash
npm install
docker compose up -d                      # Flagsmith on :8000, Postgres, Redis on :6379
```

Open http://localhost:8000, create the first (admin) user and copy an API token from Account > Keys.

```bash
export FLAGSMITH_ADMIN_TOKEN=...          # never commit this
npm run bootstrap                         # flags, warehouse, metrics, experiment; writes .env.flagsmith
npm run experiment -- start

npm run fake-llm                          # terminal 1
set -a; . ./.env.flagsmith; set +a
npm run worker                            # terminal 2 (run more than one if you like)
SIM_RUN_ID=run-1 npm run simulate         # terminal 3: 320 customers over 3 minutes

npm run experiment -- refresh             # ask Flagsmith to recompute (at most every 5 minutes)
SIM_RUN_ID=run-1 npm run report           # writes results/run-1/index.html
npm run experiment -- ship token_pacing   # only if the decision rule says so
npm run experiment -- kill on             # kill switch (and kill off)
```

Self hosted Experimentation stores events in Flagsmith's own Postgres when the environment's warehouse is "Flagsmith database". The bootstrap script sets that up. Flagsmith's docs say this is meant for trying Experimentation out, not for production traffic.

### Tests

```bash
npm test             # unit tests, plus a Redis + BullMQ end to end test when Redis is running
npm run typecheck
```

The Flagsmith test runs the worker's flag code against a real Flagsmith server. It turns the kill switch on and off, so it only runs when you opt in, and it refuses to run in an environment called `Experiment`:

```bash
FLAGSMITH_ENV=IntegrationTest npm run bootstrap && npm run experiment -- start
set -a; . ./.env.flagsmith; set +a
FLAGSMITH_IT=1 npm test
```

While a run is going, `npm run peek -- run-1` prints the job log summary so far.

## Results

See `results/` and the results page. The page says plainly when the variant loses or the result is unclear.

## Limits

- Traffic is simulated. The fake provider copies the published behaviour of OpenAI style limits but is not a real provider.
- Each customer has its own limit, so the two arms never share a budget. With one shared key the arms would interfere and an A/B split by customer would not be fair.
- One machine, one seed per run. Change `SIM_SEED` to try other workloads.

## License

MIT
