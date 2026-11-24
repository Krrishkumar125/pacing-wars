/**
 * Drive the experiment from the terminal (the dashboard does the same):
 *
 *   npm run experiment -- status
 *   npm run experiment -- start
 *   npm run experiment -- pause
 *   npm run experiment -- refresh          # recompute exposures and results (at most every 5 min)
 *   npm run experiment -- results          # print Flagsmith's results JSON
 *   npm run experiment -- ship token_pacing        # complete it and roll the winner out to everyone
 *   npm run experiment -- ship full_jitter_retry   # or keep the control
 *   npm run experiment -- kill on|off      # kill switch: pause or resume every worker
 *
 * Reads FLAGSMITH_ADMIN_TOKEN from the environment and the rest from .env.flagsmith.
 */
import { readFileSync } from 'node:fs';
import { FlagsmithAdminApi } from '../src/flagsmith/adminApi.js';
import { CONTROL_VALUE, KILL_SWITCH_FLAG, STRATEGY_FLAG, VARIANT_KEY, VARIANT_VALUE } from '../src/experiment.js';

const file = Object.fromEntries(
  readFileSync('.env.flagsmith', 'utf8')
    .split('\n')
    .filter((l) => l.includes('='))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
);
const token = process.env.FLAGSMITH_ADMIN_TOKEN;
if (!token) throw new Error('Set FLAGSMITH_ADMIN_TOKEN');
const api = new FlagsmithAdminApi({ apiUrl: file.FLAGSMITH_API_URL!, token });
const envKey = file.FLAGSMITH_ENVIRONMENT_KEY!;
const id = Number(file.FLAGSMITH_EXPERIMENT_ID);

const [cmd = 'status', arg] = process.argv.slice(2);
const print = (x: unknown) => console.log(JSON.stringify(x, null, 2));

switch (cmd) {
  case 'status': {
    const e = (await api.listExperiments(envKey)).find((x) => x.id === id);
    print({
      id,
      name: e?.name,
      status: e?.status,
      started_at: e?.started_at,
      ended_at: e?.ended_at,
      rollout_decision: e?.rollout_decision,
    });
    break;
  }
  case 'start':
  case 'pause': {
    const e = await api.experimentAction(envKey, id, cmd);
    print({ id, status: e.status });
    break;
  }
  case 'refresh':
    await api.refresh(envKey, id, 'exposures');
    await api.refresh(envKey, id, 'results');
    print({ id, refreshed: true });
    break;
  case 'results':
    print({ exposures: await api.getExposures(envKey, id), results: await api.getResults(envKey, id) });
    break;
  case 'ship': {
    if (arg !== VARIANT_VALUE && arg !== CONTROL_VALUE) {
      throw new Error(`ship needs ${VARIANT_VALUE} or ${CONTROL_VALUE}`);
    }
    let body: unknown = { rollout_decision: 'control' };
    if (arg === VARIANT_VALUE) {
      const project = (await api.request<{ project: number }>('GET', `environments/${envKey}/`)).project;
      const feature = await api.findFeature(project, STRATEGY_FLAG);
      const option = feature?.multivariate_options.find((o) => o.key === VARIANT_KEY);
      if (!option) throw new Error('variant option not found');
      body = { rollout_decision: 'variant', rollout_variant: option.id };
    }
    const e = await api.experimentAction(envKey, id, 'complete', body);
    print({ id, status: e.status, rollout_decision: e.rollout_decision, shipped: arg });
    break;
  }
  case 'kill': {
    if (arg !== 'on' && arg !== 'off') throw new Error('kill needs on or off');
    const e = await api.setFlagEnabled(envKey, KILL_SWITCH_FLAG, arg === 'on');
    print({ flag: KILL_SWITCH_FLAG, enabled: e });
    break;
  }
  default:
    throw new Error(`unknown command ${cmd}`);
}
