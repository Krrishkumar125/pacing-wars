/**
 * One-time setup of the Flagsmith side of the experiment, through the admin API:
 * organisation, project, environment, both flags, the warehouse, the two metrics
 * and the experiment itself (created, not started).
 *
 * Safe to re-run: everything is looked up by name first.
 *
 *   FLAGSMITH_API_URL=http://localhost:8000/api/v1/ FLAGSMITH_ADMIN_TOKEN=... npm run bootstrap
 *
 * Prints the environment key and writes it (plus a new server-side key on first run)
 * to .env.flagsmith, which is gitignored.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { FlagsmithAdminApi } from '../src/flagsmith/adminApi.js';
import {
  CONTROL_VALUE,
  EVENT_429S,
  EVENT_LATENCY,
  EVENT_ON_TIME,
  HYPOTHESIS,
  KILL_SWITCH_FLAG,
  STRATEGY_FLAG,
  VARIANT_KEY,
  VARIANT_VALUE,
} from '../src/experiment.js';

const env = (name: string, fallback?: string): string => {
  const v = process.env[name] ?? fallback;
  if (!v) throw new Error(`Missing ${name}`);
  return v;
};

const apiUrl = env('FLAGSMITH_API_URL', 'http://localhost:8000/api/v1/');
const api = new FlagsmithAdminApi({ apiUrl, token: env('FLAGSMITH_ADMIN_TOKEN') });
const ENV_FILE = '.env.flagsmith';
const EXPERIMENT_NAME = 'Pacing Wars: jitter retry vs token pacing';

const org = await api.ensureOrganisation(env('FLAGSMITH_ORG', 'Pacing Wars'));
const project = await api.ensureProject(org.id, env('FLAGSMITH_PROJECT', 'pacing-wars'));
const environment = await api.ensureEnvironment(project.id, env('FLAGSMITH_ENV', 'Development'));

const strategy = await api.ensureFeature(project.id, {
  name: STRATEGY_FLAG,
  type: 'MULTIVARIATE',
  initial_value: CONTROL_VALUE,
  default_enabled: true,
  description: "How a customer's LLM jobs handle rate limits. Control: full_jitter_retry. Variant: token_pacing.",
});
const pacing = await api.ensureMvOption(project.id, strategy.id, {
  key: VARIANT_KEY,
  value: VARIANT_VALUE,
  defaultPercentage: 0,
});
const killSwitch = await api.ensureFeature(project.id, {
  name: KILL_SWITCH_FLAG,
  type: 'STANDARD',
  default_enabled: false,
  description: 'Kill switch. When on, workers stop taking LLM jobs until it is turned off.',
});

const warehouse = await api.ensureFlagsmithWarehouse(environment.api_key);

const onTime = await api.ensureMetric(environment.api_key, {
  name: 'Jobs done within 60 s',
  description: `Mean of ${EVENT_ON_TIME} (1 or 0 per job), so each customer's on-time rate is compared.`,
  aggregation: 'mean',
  direction: 'up',
  event: EVENT_ON_TIME,
});
const fourTwentyNines = await api.ensureMetric(environment.api_key, {
  name: '429s per job',
  description: `Mean of ${EVENT_429S} (count of 429 responses per job). Guardrail.`,
  aggregation: 'mean',
  direction: 'down',
  event: EVENT_429S,
});
const latency = await api.ensureMetric(environment.api_key, {
  name: 'Job latency (s)',
  description: `Mean of ${EVENT_LATENCY}, seconds from enqueue to finish.`,
  aggregation: 'mean',
  direction: 'down',
  event: EVENT_LATENCY,
});

let experiment = (await api.listExperiments(environment.api_key)).find(
  (e) => e.name === EXPERIMENT_NAME && e.status !== 'completed',
);
if (!experiment) {
  experiment = await api.createExperiment(environment.api_key, {
    feature: strategy.id,
    name: EXPERIMENT_NAME,
    hypothesis: HYPOTHESIS,
    metrics: [
      { metric: onTime.id, expected_direction: 'increase' },
      { metric: fourTwentyNines.id, expected_direction: 'decrease' },
      { metric: latency.id, expected_direction: 'decrease' },
    ],
    experiment_rollout: {
      enabled: true,
      rollout_percentage: 100,
      feature_state_value: { type: 'string', value: CONTROL_VALUE },
      multivariate_feature_state_values: [{ multivariate_feature_option: pacing.id, percentage_allocation: 50 }],
    },
  });
}

let serverKey = '';
if (existsSync(ENV_FILE)) {
  // Reuse the server key only if it belongs to this same environment.
  const previous = readFileSync(ENV_FILE, 'utf8');
  if (previous.includes(`FLAGSMITH_ENVIRONMENT_KEY=${environment.api_key}\n`)) {
    serverKey = /FLAGSMITH_SERVER_KEY=(\S+)/.exec(previous)?.[1] ?? '';
  }
}
if (!serverKey) serverKey = await api.createServerKey(environment.api_key, 'pacing-wars-worker');

writeFileSync(
  ENV_FILE,
  [
    `FLAGSMITH_API_URL=${apiUrl}`,
    `FLAGSMITH_ENVIRONMENT_KEY=${environment.api_key}`,
    `FLAGSMITH_SERVER_KEY=${serverKey}`,
    `FLAGSMITH_EXPERIMENT_ID=${experiment.id}`,
    '',
  ].join('\n'),
  { mode: 0o600 },
);

console.log(
  JSON.stringify(
    {
      organisation: org.id,
      project: project.id,
      environment: environment.name,
      flags: { [STRATEGY_FLAG]: strategy.id, [KILL_SWITCH_FLAG]: killSwitch.id, variantOption: pacing.id },
      warehouse,
      metrics: { onTime: onTime.id, fourTwentyNines: fourTwentyNines.id, latency: latency.id },
      experiment: { id: experiment.id, status: experiment.status },
      wrote: ENV_FILE,
    },
    null,
    2,
  ),
);
