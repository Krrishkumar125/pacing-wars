import { describe, expect, it } from 'vitest';
import { parseRunMeta, runMetaKey } from '../src/sim/runMeta.js';

describe('run settings saved by the simulator', () => {
  it('parses what the simulator writes', () => {
    const meta = { customers: 120, seed: 42, spreadMs: 60_000, jobs: 3457, startedAt: 1 };
    expect(parseRunMeta(JSON.stringify(meta))).toEqual(meta);
    expect(runMetaKey('run-1')).toBe('pw:run:run-1:meta');
  });

  it('ignores missing, broken or partial values instead of guessing', () => {
    expect(parseRunMeta(null)).toBeUndefined();
    expect(parseRunMeta('{oops')).toBeUndefined();
    expect(parseRunMeta(JSON.stringify({ customers: 120, seed: 42 }))).toBeUndefined();
  });
});
