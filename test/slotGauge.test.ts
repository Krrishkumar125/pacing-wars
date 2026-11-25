import { describe, expect, it } from 'vitest';
import { SlotGauge } from '../src/worker/createWorker.js';

describe('SlotGauge', () => {
  it('tracks busy slots and remembers the peak', () => {
    const g = new SlotGauge();
    g.enter();
    g.enter();
    g.leave();
    g.enter();
    g.enter();
    expect(g.inUse).toBe(3);
    expect(g.peak).toBe(3);
    g.leave();
    g.leave();
    g.leave();
    expect(g.inUse).toBe(0);
    expect(g.peak).toBe(3);
  });
});
