import { describe, expect, it } from 'vitest';

import { StallDetector } from '../src/stall.js';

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
    expect(d.playing).toBe(false);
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
