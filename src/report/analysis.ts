/** Everything the results page computes from the job log on top of the per arm summary. */
import { CONTROL_VALUE, VARIANT_VALUE } from '../experiment.js';
import type { Customer } from '../sim/customers.js';
import type { JobRecord } from '../worker/processor.js';
import { breakdownByLoad, perCustomerMeans, type BandRow } from './breakdown.js';
import { bootstrap, sampleRatio, welch, type Interval, type SampleRatio, type WelchResult } from './inference.js';

export interface MetricCheck {
  welch?: WelchResult;
  bootstrap?: Interval;
}

export interface Analysis {
  onTime: MetricCheck;
  rateLimited: MetricCheck;
  split: SampleRatio;
  bands: BandRow[];
}

function check(records: JobRecord[], value: (r: JobRecord) => number, seed: number): MetricCheck {
  const per = perCustomerMeans(records, value);
  const w = welch(per[CONTROL_VALUE], per[VARIANT_VALUE]);
  const b = bootstrap(per[CONTROL_VALUE], per[VARIANT_VALUE], { seed });
  return { ...(w ? { welch: w } : {}), ...(b ? { bootstrap: b } : {}) };
}

export function analyze(records: JobRecord[], customers: Customer[]): Analysis {
  const per = perCustomerMeans(records, () => 1);
  return {
    onTime: check(records, (r) => (r.onTime ? 1 : 0), 1),
    rateLimited: check(records, (r) => r.rateLimited, 2),
    split: sampleRatio(per[CONTROL_VALUE].length, per[VARIANT_VALUE].length),
    bands: breakdownByLoad(records, customers),
  };
}
