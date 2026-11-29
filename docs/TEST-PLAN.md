# Test plan

## Automated (`npm test`)

| Area            | File                                 | What it proves                                                                                                                                                                                                                         |
| --------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Token bucket    | `test/tokenBucket.test.ts`           | Refill, exact waits, penalty debt capped at one window.                                                                                                                                                                                |
| Provider limits | `test/limiter.test.ts`               | RPM and TPM checked together, rejected requests counted (and the switch to turn that off), oversized requests refused.                                                                                                                 |
| Fake LLM API    | `test/fakeLlmServer.test.ts`         | Real HTTP: usage, `x-ratelimit-*` headers, 429 with `retry-after-ms`, 401 for unknown keys.                                                                                                                                            |
| Strategy A      | `test/fullJitterRetry.test.ts`       | Delay bounds, `retry-after` honoured, gives up after max attempts, no retry on non 429 errors.                                                                                                                                         |
| Strategy B      | `test/tokenPacing.test.ts`           | Second call waits for budget instead of being sent early, a slipped 429 is counted and retried, timeout reported as failure.                                                                                                           |
| Processor       | `test/processor.test.ts`             | On time = 1, late = 0 (queue wait counts), failures = 0, strategy follows the flag, kill switch sends nothing, duplicate processing records once.                                                                                      |
| Customers       | `test/customers.test.ts`             | Deterministic per seed, provider and generator agree on plans, 300+ customers, all tiers.                                                                                                                                              |
| Stats           | `test/stats.test.ts`                 | Per customer mean first (same as Flagsmith Mean), pooled numbers, quantiles.                                                                                                                                                           |
| Results page    | `test/render.test.ts`                | Ship only on >= 95% chance to win with guardrail intact, honest "no clear winner" text, no em or en dashes, partial run warning, load chart, both intervals, split warning, Flagsmith vs job log table.                                |
| Telemetry       | `test/telemetry.test.ts`             | Every provider answer is counted per arm (429s and the final ok), a job held by the kill switch counts as parked with no provider call, the Redis hash format round trips.                                                             |
| Second opinion  | `test/inference.test.ts`             | Normal and t quantiles match tables, Welch matches a hand computed example, bootstrap is reproducible and agrees with Welch on a large sample, sample ratio test passes 160/160 and 150/170 and flags 100/220.                         |
| Load breakdown  | `test/breakdown.test.ts`             | Peak load uses the busiest 60 s window, switches to requests when RPM is tighter, the seeded workload has customers on both sides of 1.0x, arms compared per band and per customer.                                                    |
| Dashboard       | `test/dashboard.test.ts`             | Per second series and cumulative on time share are right, empty runs do not break, the server serves the page, rejects odd run ids, and the kill switch endpoint needs both an admin token and the custom header.                      |
| Run settings    | `test/runMeta.test.ts`               | Saved run settings parse back, and broken or partial values are ignored instead of guessed.                                                                                                                                            |
| Committed runs  | `test/committedResults.test.ts`      | Each committed run in results/ is rebuilt from its job log: every expected job once, each customer on one strategy, per arm numbers and analysis equal to the published summary.                                                       |
| Admin API       | `test/adminApi.test.ts`              | Warehouse switched to Flagsmith database, metrics not duplicated, typed errors.                                                                                                                                                        |
| End to end      | `test/integration.redis.test.ts`     | Real Redis + BullMQ + fake API + both strategies: every job recorded once even when enqueued twice, pacing gets fewer 429s, kill switch parks jobs and they finish after it is turned off. Skipped without Redis.                      |
| Flagsmith       | `test/integration.flagsmith.test.ts` | Real Flagsmith server: the flag splits 60 customers across both strategies, each customer keeps its strategy, the kill switch reaches the worker within a refresh. Opt in with `FLAGSMITH_IT=1`; refuses the `Experiment` environment. |

## Manual checks against a real Flagsmith (before recording the demo)

1. `npm run bootstrap` twice: second run creates nothing new.
2. Warehouse card shows Connected; "events received" goes up during a run.
3. Experiment page: exposures split roughly 50/50 across 320 customers (sample ratio check passes).
4. Kill switch: `npm run experiment -- kill on` mid run. Within 5 to 10 s the fake API request count stops growing (`curl localhost:4010/stats`). `kill off`; jobs resume and finish. (Dry run on 24 Nov: 0 requests from 8 s to 20 s after `kill on`.)
5. Results page numbers match Flagsmith's per variant means (sum / n for each metric).
6. `npm run experiment -- ship <winner>`: experiment shows Completed with the rollout decision; a new customer id gets the winner's value.
7. Full run completeness: report shows N of N jobs recorded.
