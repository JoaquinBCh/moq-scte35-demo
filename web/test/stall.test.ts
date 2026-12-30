import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeClock } from './fakes.js';
import { restartOnStall, StallDetector } from '../src/stall.js';

describe('StallDetector', () => {
  it('fires 8 s after the last new frame', () => {
    const d = new StallDetector(0);
    expect(d.stalled(1000, 1n, true)).toBe(false);
    expect(d.stalled(5000, 2n, true)).toBe(false);
    expect(d.stalled(12_999, 2n, true)).toBe(false);
    expect(d.stalled(13_000, 2n, true)).toBe(true);
  });

  it('waits longer for the first frame', () => {
    const d = new StallDetector(0);
    expect(d.stalled(19_999, null, true)).toBe(false);
    expect(d.stalled(20_000, null, true)).toBe(true);
  });

  it('counts a frame that vanished as a stopped picture', () => {
    const d = new StallDetector(0);
    d.stalled(1000, 1n, true);
    expect(d.stalled(9000, null, true)).toBe(true);
  });

  it('does not count the time in a hidden tab', () => {
    const d = new StallDetector(0);
    d.stalled(1000, 1n, true);
    expect(d.stalled(60_000, 1n, false)).toBe(false);
    expect(d.stalled(67_000, 1n, true)).toBe(false);
    expect(d.stalled(68_000, 1n, true)).toBe(true);
  });
});

describe('restartOnStall', () => {
  beforeEach(() => { fakeClock(); vi.stubGlobal('document', { visibilityState: 'visible' }); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  /** A picture that moves until told not to, and what was done about it. */
  function watch(restart: () => Promise<void>) {
    const x = { frame: 0n as bigint | null, moving: true, log: [] as string[] };
    window.setInterval(() => { if (x.moving && x.frame !== null) x.frame += 1n; }, 100);
    restartOnStall('output', () => x.frame, restart, (msg) => x.log.push(msg));
    return x;
  }

  it('leaves a moving picture alone', async () => {
    const restart = vi.fn(async () => {});
    watch(restart);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(restart).not.toHaveBeenCalled();
  });

  it('starts the player again once, and gives the new one time', async () => {
    const restart = vi.fn(async () => { x.frame = null; });
    const x = watch(restart);
    await vi.advanceTimersByTimeAsync(5000);
    x.moving = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(restart).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('goes on trying while nothing shows, also when the start fails', async () => {
    const restart = vi.fn(async () => { throw new Error('no server'); });
    const x = watch(restart);
    x.frame = null;
    await vi.advanceTimersByTimeAsync(70_000);
    expect(restart).toHaveBeenCalledTimes(3);
    expect(x.log).toContain('the output player did not start: no server');
  });
});
