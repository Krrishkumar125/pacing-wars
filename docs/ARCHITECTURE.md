# Architecture

This page is a walk through the code, in the order a job moves through it.

## Pieces

| Piece                | File                                    | Role                                                                                                 |
| -------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Experiment constants | `src/experiment.ts`                     | Flag names, variant values, event names, hypothesis. One source for code and bootstrap.              |
| Simulated customers  | `src/sim/customers.ts`                  | 320 customers from a seed. Plan (starter, growth, scale) and job bursts per customer.                |
| Traffic generator    | `src/sim/main.ts`                       | Enqueues each burst at its time. Job id = run + customer + sequence, so a rerun adds nothing twice.  |
| Fake LLM API         | `src/fake-llm/*`                        | OpenAI shaped chat endpoint with per key RPM and TPM token buckets.                                  |
| LLM client           | `src/llm/client.ts`                     | `fetch` wrapper. Non 2xx answers become `LlmHttpError` with status and headers.                      |
| Strategy A           | `src/strategies/fullJitterRetry.ts`     | Retry on 429 with full jitter, honouring `retry-after`.                                              |
| Strategy B           | `src/strategies/tokenPacing.ts`         | llm-pacer budget per customer in Redis. Waits for room, then sends.                                  |
| Flagsmith gateway    | `src/flagsmith/gateway.ts`              | Local evaluation, exposure tracking, metric events, kill switch.                                     |
| Processor            | `src/worker/processor.ts`               | One job: kill switch, strategy, call, record once. Pure, tested with fakes.                          |
| BullMQ worker        | `src/worker/createWorker.ts`, `main.ts` | Wraps the processor; parks jobs while the kill switch is on.                                         |
| Admin API client     | `src/flagsmith/adminApi.ts`             | Typed calls for bootstrap, experiment control and results.                                           |
| Telemetry            | `src/worker/telemetry.ts`               | Counts every provider answer per second and per arm (ok, 429, parked) in one Redis hash per run.     |
| Run settings         | `src/sim/runMeta.ts`                    | The simulator saves customers, seed and spread, so the dashboard and report rebuild the same run.    |
| Report               | `src/report/*`                          | Per arm stats from the job log, Flagsmith results, HTML page.                                        |
| Second opinion       | `src/report/inference.ts`               | Welch interval, seeded bootstrap interval and sample ratio test, one value per customer.             |
| Load breakdown       | `src/report/breakdown.ts`               | Peak load per customer (busiest 60 s vs its plan) and the arms compared inside each load band.       |
| Live dashboard       | `src/dashboard/*`                       | Pure state builder, a small HTTP server on 127.0.0.1 and one static page that polls it every second. |
| Demo                 | `scripts/demo.ts`                       | Starts fake API, worker and dashboard, runs the simulator, waits for every job, writes the report.   |

## A job's path

1. `sim/main.ts` adds `{ runId, customerId, seq, promptTokens, maxTokens, enqueuedAt }` to the `llm-jobs` queue.
2. A worker picks it up. `processLlmJob` asks the gateway `isPaused()`. If the kill switch is on, the job is moved to delayed for 5 s and nothing is sent.
3. `strategyFor(customerId)` evaluates `llm_call_strategy` for that identity in memory. The first time a customer is enrolled, an exposure is sent.
4. The chosen strategy runs the call:
   - A sends at once. On 429 it sleeps `max(retry-after, random(0, min(cap, base * 2^n)))` and tries again.
   - B asks llm-pacer for `promptTokens + maxTokens` from the customer's budget (95% of the plan). It waits until the budget has room, then sends. The lease keeps the full charge, because the provider charges `max_tokens` up front.
5. Latency = finish time minus `enqueuedAt`. On time = finished OK and latency <= 60 s.
6. `outcomes.claim(jobId)` (Redis `SET NX`) makes sure the outcome is recorded only once. Then three events go to Flagsmith and one JSON line goes to the run log in Redis.
7. Along the way, every provider answer (and every job the kill switch holds back) adds 1 to a per second counter for its arm. The dashboard draws these, which is how you see the 429 storm while it happens instead of after.

## How the results are checked

- `summarizeRun` (`src/report/stats.ts`) averages per customer first, then across customers, the same way Flagsmith aggregates a Mean metric. The results page puts both side by side ("Do the numbers agree?").
- `analyze` (`src/report/analysis.ts`) takes one value per customer and computes a Welch 95% interval and a bootstrap 95% interval (4,000 resamples, fixed seed) for the difference. If they point the same way as Flagsmith's credible interval, the result does not depend on one stats engine. Using the customer, not the job, as the unit matters: a customer's jobs share one rate limit, so they are not independent.
- The sample ratio test is a chi square test of customers per arm against the planned 50/50. A p value under 0.001 means the split itself is broken and the page says so in a warning.
- `peakLoad` (`src/report/breakdown.ts`) finds each customer's busiest 60 second window of jobs and divides it by the plan (tokens or requests, whichever is tighter). The page compares the arms inside three bands. The hypothesis predicts no gap when the burst fits and a big gap when it does not, so this is a check on the mechanism, not only on the average.

## Why these choices

- **Per customer limits.** Tenants of an LLM product usually each bring a key or have their own quota. It also keeps the experiment clean: A's retry storm cannot steal B's budget.
- **Rejected requests count.** OpenAI's guide says "unsuccessful requests contribute to your per-minute limit, so continuously resending a request won't work" (https://developers.openai.com/cookbook/examples/how_to_handle_rate_limits). The fake API does the same, with the penalty capped at one window, like a sliding window counter.
- **The control is strong.** Full jitter is the AWS recommended backoff, and it also waits for `retry-after`. Beating a weak control would prove nothing.
- **Mean, not Occurrence.** Flagsmith aggregates per identity. Mean of 1/0 per job is the per customer on time rate.
- **Local evaluation.** No flag request per job; flags refresh every 5 s, which is also how fast the kill switch and the winner rollout take effect.
- **Worker concurrency is high (2000).** Both strategies hold a worker slot while they wait (A sleeping between retries, B waiting for budget). The slot pool must never be the bottleneck, or one arm could slow the other. The worker logs the peak in use.
- **Exactly once recording.** BullMQ can run a stalled job again. The `SET NX` marker stops a second set of events.

## Flagsmith setup (what bootstrap creates)

- Organisation `Pacing Wars`, project `pacing-wars`, one environment per run (for example `Experiment`).
- Feature `llm_call_strategy`: multivariate, base value `full_jitter_retry` (reported as `control`), option `token_pacing` with key `token_pacing`.
- Feature `llm_jobs_paused`: standard flag, off.
- Warehouse connection: type `postgres`, config `{ "source": "flagsmith_database" }` (events stored in Flagsmith's Postgres).
- Metrics: `job_done_within_60s` Mean up, `provider_429s_per_job` Mean down, `job_latency_seconds` Mean down.
- Experiment: 100% rollout, 50/50 split, the three metrics, the hypothesis text. Started with `npm run experiment -- start`.
