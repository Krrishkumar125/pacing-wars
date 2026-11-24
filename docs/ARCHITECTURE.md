# Architecture

This page is a walk through the code, in the order a job moves through it.

## Pieces

| Piece                | File                                    | Role                                                                                                |
| -------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Experiment constants | `src/experiment.ts`                     | Flag names, variant values, event names, hypothesis. One source for code and bootstrap.             |
| Simulated customers  | `src/sim/customers.ts`                  | 320 customers from a seed. Plan (starter, growth, scale) and job bursts per customer.               |
| Traffic generator    | `src/sim/main.ts`                       | Enqueues each burst at its time. Job id = run + customer + sequence, so a rerun adds nothing twice. |
| Fake LLM API         | `src/fake-llm/*`                        | OpenAI shaped chat endpoint with per key RPM and TPM token buckets.                                 |
| LLM client           | `src/llm/client.ts`                     | `fetch` wrapper. Non 2xx answers become `LlmHttpError` with status and headers.                     |
| Strategy A           | `src/strategies/fullJitterRetry.ts`     | Retry on 429 with full jitter, honouring `retry-after`.                                             |
| Strategy B           | `src/strategies/tokenPacing.ts`         | llm-pacer budget per customer in Redis. Waits for room, then sends.                                 |
| Flagsmith gateway    | `src/flagsmith/gateway.ts`              | Local evaluation, exposure tracking, metric events, kill switch.                                    |
| Processor            | `src/worker/processor.ts`               | One job: kill switch, strategy, call, record once. Pure, tested with fakes.                         |
| BullMQ worker        | `src/worker/createWorker.ts`, `main.ts` | Wraps the processor; parks jobs while the kill switch is on.                                        |
| Admin API client     | `src/flagsmith/adminApi.ts`             | Typed calls for bootstrap, experiment control and results.                                          |
| Report               | `src/report/*`                          | Per arm stats from the job log, Flagsmith results, HTML page.                                       |

## A job's path

1. `sim/main.ts` adds `{ runId, customerId, seq, promptTokens, maxTokens, enqueuedAt }` to the `llm-jobs` queue.
2. A worker picks it up. `processLlmJob` asks the gateway `isPaused()`. If the kill switch is on, the job is moved to delayed for 5 s and nothing is sent.
3. `strategyFor(customerId)` evaluates `llm_call_strategy` for that identity in memory. The first time a customer is enrolled, an exposure is sent.
4. The chosen strategy runs the call:
   - A sends at once. On 429 it sleeps `max(retry-after, random(0, min(cap, base * 2^n)))` and tries again.
   - B asks llm-pacer for `promptTokens + maxTokens` from the customer's budget (95% of the plan). It waits until the budget has room, then sends. The lease keeps the full charge, because the provider charges `max_tokens` up front.
5. Latency = finish time minus `enqueuedAt`. On time = finished OK and latency <= 60 s.
6. `outcomes.claim(jobId)` (Redis `SET NX`) makes sure the outcome is recorded only once. Then three events go to Flagsmith and one JSON line goes to the run log in Redis.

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
