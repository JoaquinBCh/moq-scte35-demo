// The insertion controller with players that only say what is on screen: the
// cases a healthy stream does not show.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/canvas.js', () => ({ sizeCanvas: () => {} }));

import { InsertionController } from '../src/sgai.js';
import { AD_SIGNAL_EVENT_TYPE } from '../src/ad-signal.js';
import type { BeaconSender } from '../src/tracking.js';
import { FakePlayer, fakeClock, keys, record, signed, slot, T0 } from './fakes.js';

function setup() {
  const live = new FakePlayer();
  const ads = new Map<string, FakePlayer>();
  const fired: string[] = [], refused: string[] = [];
  const el = () => ({ classList: { add() {}, remove() {} }, appendChild() {}, remove() {} }) as unknown as HTMLElement;
  const controller = new InsertionController({
    live: live as never, liveHost: el(), adHost: el(), keys,
    beacons: { send: (e: { urls: string[] }) => fired.push(new URL(e.urls[0]!).pathname.slice(1)) } as unknown as BeaconSender,
    openPlayer: (_host, media) => { const p = new FakePlayer(); ads.set(media.namespace.split('/')[1]!, p); return p as never; },
    log: () => {}, onRefused: (r) => refused.push(r.reason),
  });
  /** Time passes: the live stream plays, and so do the ads that were started. */
  const run = async (ms: number): Promise<void> => {
    for (let t = 0; t < ms; t += 10) {
      live.frameMs = Date.now();
      for (const p of ads.values()) {
        const last = p.calls.filter((c) => c !== 'destroy').at(-1) ?? '';
        const seek = /^seek (\d+)/.exec(last);
        if (seek) { p.frameMs = Number(seek[1]); p.calls.push('playing'); p.emit('playing'); }
        else if ((last === 'playing' || last === 'play') && p.frameMs !== null) p.frameMs = Math.min(p.frameMs + 10, 9967);
      }
      await vi.advanceTimersByTimeAsync(10);
    }
  };
  const receive = async (r: Record<string, unknown>): Promise<void> => {
    live.emit('event_timeline', { eventType: AD_SIGNAL_EVENT_TYPE, records: [{ wire: r }] });
    // The signature check runs outside the fake clock.
    await vi.waitFor(async () => { await controller.settled(); });
  };
  const ready = (name: string): void => ads.get(name)!.emit('ready', { isLive: false });
  return { controller, live, ads, fired, refused, run, receive, ready };
}

describe('insertion controller', () => {
  beforeEach(() => {
    fakeClock();
    vi.stubGlobal('document', { createElement: () => ({ classList: { add() {} }, remove() {} }) });
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('plays and measures a break of two ads', async () => {
    const x = setup();
    await x.receive(signed(record(slot('a', 0, 10), slot('b', 10, 10))));
    await x.run(2100); x.ready('a');
    await x.run(10_000); x.ready('b');
    await x.run(14_000);
    const full = ['loaded', 'impression', 'start', 'firstQuartile', 'midpoint', 'thirdQuartile', 'complete'];
    expect(x.fired).toEqual(['pod/podStart', ...full.map((e) => `a/${e}`), ...full.map((e) => `b/${e}`), 'pod/podEnd']);
    expect(x.controller.ad).toBeNull();
  });

  it('neither plays nor measures a record that does not verify', async () => {
    const x = setup();
    const good = signed(record(slot('a', 0, 10)));
    const forged = structuredClone(good) as { data: { payload: { slots: { media: { uri: string }[] }[] }[] } };
    forged.data.payload[0]!.slots[0]!.media[0]!.uri = 'moqt://r/p#msf:evil-x--catalog';
    await x.receive(forged as never);
    await x.receive(record(slot('a', 0, 10)));
    await x.run(8000);
    expect(x.refused).toEqual(['the signature does not verify', 'no sig']);
    expect(x.ads.size).toBe(0);
    expect(x.fired).toEqual([]);
  });

  it('reports an ad that fails, and plays the next one', async () => {
    const x = setup();
    await x.receive(signed(record(slot('a', 0, 5), slot('b', 5, 10))));
    await x.run(2100);
    x.ads.get('a')!.emit('error', { severity: 'fatal', message: 'gone' });
    await x.run(5000); x.ready('b');
    await x.run(14_000);
    expect(x.fired.slice(0, 4)).toEqual(['a/error', 'pod/podStart', 'b/loaded', 'b/impression']);
    expect(x.fired.at(-1)).toBe('pod/podEnd');
  });

  it('does not measure the ad a viewer joined in the middle of', async () => {
    const x = setup();
    vi.setSystemTime(T0 + 9000);
    await x.receive(signed(record(slot('a', 0, 10), slot('b', 10, 10))));
    await x.run(100); x.ready('a');
    await x.run(100);
    expect(x.ads.get('a')!.calls.find((c) => c.startsWith('seek'))).toMatch(/^seek 4[01]\d\d$/);
    await x.run(4000); x.ready('b');
    await x.run(16_000);
    expect(x.fired[0]).toBe('pod/podStart');
    expect(x.fired.filter((e) => e.startsWith('a/'))).toEqual([]);
    expect(x.fired).toContain('b/complete');
  });

  it('delays the break while paused, and goes on from there', async () => {
    const x = setup();
    await x.receive(signed(record(slot('a', 0, 10))));
    await x.run(2100); x.ready('a');
    await x.run(5000);
    x.controller.togglePause(); await x.run(20_000);
    expect(x.controller.ad?.paused).toBe(true);
    expect(x.fired).not.toContain('a/midpoint');
    x.controller.togglePause(); await x.run(9000);
    expect(x.fired.slice(-7)).toEqual(['a/pause', 'a/resume', 'a/firstQuartile', 'a/midpoint', 'a/thirdQuartile', 'a/complete', 'pod/podEnd']);
  });

  it('skips only past the skip offset, and a skipped ad is not complete', async () => {
    const x = setup();
    await x.receive(signed(record(slot('a', 0, 10))));
    await x.run(2100); x.ready('a');
    await x.run(4000); x.controller.skip();
    expect(x.fired).not.toContain('a/skip');
    await x.run(3000); x.controller.skip();
    await x.run(8000);
    expect(x.fired.at(-1)).toBe('a/skip');
    expect(x.fired).not.toContain('a/complete');
  });

  it('ends the pod when the last ad played, whatever was skipped before', async () => {
    const x = setup();
    await x.receive(signed(record(slot('a', 0, 10), slot('b', 10, 10))));
    await x.run(2100); x.ready('a');
    await x.run(7000); x.controller.skip();
    await x.run(3000); x.ready('b');
    await x.run(14_000);
    expect(x.fired).toContain('a/skip');
    expect(x.fired.slice(-2)).toEqual(['b/complete', 'pod/podEnd']);
  });

  it('does not end the pod when the last ad fails on screen', async () => {
    const x = setup();
    await x.receive(signed(record(slot('a', 0, 10))));
    await x.run(2100); x.ready('a');
    await x.run(6000);
    x.ads.get('a')!.emit('error', { severity: 'fatal', message: 'gone' });
    await x.run(8000);
    expect(x.fired.at(-1)).toBe('a/error');
  });

  it('takes a corrected record for the same break', async () => {
    const x = setup();
    await x.receive(signed(record(slot('a', 0, 10), slot('b', 10, 10))));
    await x.run(2100); x.ready('a');
    await x.run(4000);
    await x.receive(signed(record(slot('a', 0, 10), slot('c', 10, 5))));
    await x.run(6000); x.ready('c');
    await x.run(10_000);
    expect([...x.ads.keys()]).toEqual(['a', 'c']);
    expect(x.fired.filter((e) => e === 'a/start')).toHaveLength(1);
    expect(x.fired.filter((e) => e.startsWith('c/'))).toContain('c/complete');
  });

  it('keeps the ad on screen when the live player is started again', async () => {
    const x = setup(), other = new FakePlayer();
    await x.receive(signed(record(slot('a', 0, 10))));
    await x.run(2100); x.ready('a');
    await x.run(5000);
    x.controller.replaceLive(other as never);
    expect(x.controller.ad).toMatchObject({ name: 'a' });
    await x.run(12_000);
    expect(x.fired).toContain('a/complete');
    expect(x.controller.ad).toBeNull();
    expect(x.controller.screen).toBe(other);
  });
});
