# Pre-registration

Written before the primary run, so the analysis cannot be bent to fit the result afterwards. Any change after the primary run starts gets a dated note at the bottom.

## Question

When an LLM backend serves many customers, each with its own provider rate limit, and a customer sends a burst of jobs bigger than that limit, which client strategy gets more jobs done on time?

- **A (control):** retry on 429 with full jitter, honouring `retry-after`. The common default, and the AWS recommended backoff.
- **B (variant):** client side token pacing with [llm-pacer](https://www.npmjs.com/package/llm-pacer). Never send what the budget cannot take.

## Hypothesis

B finishes a higher share of each customer's jobs within 60 seconds than A, and B gets fewer 429s per job.

Predicted shape: no difference for customers whose busiest minute fits inside their limit, a growing difference above that.

## Design

| Item           | Choice                                                                                                                                |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Unit           | Customer (Flagsmith identity). Sticky assignment through the multivariate flag `llm_call_strategy`.                                   |
| Split          | 50/50, 100% of customers enrolled, set in the Flagsmith experiment.                                                                   |
| Traffic        | 320 simulated customers, seed 42, 180 second spread, about 9,500 jobs. Plans: starter 50%, growth 35%, scale 15%.                     |
| Provider       | Fake OpenAI shaped API. Per customer RPM and TPM. Charges `prompt + max_tokens` up front. Rejected requests count against the minute. |
| Primary metric | `job_done_within_60s`: 1 or 0 per job, Flagsmith Mean (per customer first). Higher is better.                                         |
| Guardrail      | `provider_429s_per_job`: Flagsmith Mean. Lower is better. Must not clearly get worse (credible interval lower bound above zero).      |
| Informational  | `job_latency_seconds`, measured from enqueue, so queue wait counts against pacing.                                                    |
| Time budget    | Both strategies give up after 5 minutes per job (A also after 10 attempts). A job that gives up counts as 0.                          |

## Decision rule

Roll `token_pacing` out to everyone with the same flag (`npm run experiment -- ship token_pacing`) only if:

1. Flagsmith's chance to win for B on the primary metric is at least 95%, and
2. the guardrail did not clearly get worse.

If Flagsmith's chance to win is 5% or less, keep the control. Anything in between: no clear winner, nothing is rolled out, and the README says so.

## Checks before reading the result

- **Every job recorded once:** the job log has exactly the expected number of jobs.
- **Sample ratio:** customers per arm near 50/50 (chi square p above 0.001), and Flagsmith's own sample ratio check agrees.
- **Numbers agree:** each arm's per customer mean from our job log matches Flagsmith's sum / n for the same metric.
- **Second opinion:** Welch and bootstrap 95% intervals on the per customer values, computed from the job log, point the same way as Flagsmith's credible interval.

## How big a difference can this detect

From the full scale dry run (320 customers, 24 Nov): the standard error of the difference in per customer on time rates was about 1.8 points. With 80% power at a two sided 5% level, the smallest true difference this design reliably detects is about 2.8 x 1.8 = 5 points. Smaller real effects may come out as "no clear winner", and that will be reported as such.

## Secondary runs (not part of the decision)

Run in separate Flagsmith environments so they never mix with the primary data:

1. **Rejected requests not counted** (`FAKE_LLM_COUNT_REJECTED=false`). Some providers do not charge failed requests against the limit. Does the answer change?
2. **Another seed** (`SIM_SEED=7`). Is the result tied to one workload?

## Changes after the primary run started

None. The design, metrics and decision rule above were used as written.

## Outcome (29 Nov 2026)

- Primary run `run-1`: all 9,545 jobs recorded once. Split 155 / 165 customers (chi square p = 0.58). Flagsmith means match the job log.
- Primary metric: 86.1% (control) vs 97.7% (token pacing). Flagsmith lift +13.6%, credible interval +9.2% to +17.9%, chance to win over 99.9%. Welch and bootstrap intervals on the job log: +8.3 to +15.0 points.
- Guardrail: 429s per job 1.43 vs 0. Did not get worse.
- Decision: ship. `npm run experiment -- ship token_pacing` completed the experiment with the variant rolled out.
- Predicted shape held: no gap for bursts that fit (100% vs 100%), +24.2 points far over the limit.
- Secondary run 1 (rejected requests not counted): 98.9% vs 97.8%, Flagsmith chance to win for pacing 3.4%. The win depends on how the provider counts failed requests.
- Secondary run 2 (another seed): not run.
