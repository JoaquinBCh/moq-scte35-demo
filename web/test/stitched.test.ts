// SSAI: the ads are in the stream, and this only reports them.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AD_SIGNAL_EVENT_TYPE } from '../src/ad-signal.js';
import { StitchedAds, type StitchedOptions } from '../src/stitched.js';
import type { KeyProvision } from '../src/record-sig.js';
import type { BeaconSender } from '../src/tracking.js';
import { FakePlayer, fakeClock, keys, record, signed, slot, T0 } from './fakes.js';

/** What the ssai-server asks for: no media, and nothing it cannot offer. */
const stitched = (name: string, start: number, duration: number) => {
  const { media: _, skipOffset: __, ...s } = slot(name, start, duration);
  const extra = ['mute', 'unmute', 'clickTracking', 'playerExpand', 'playerCollapse'];
  return {
    ...s, clickThrough: 'https://shop.example/',
    tracking: [...s.tracking.filter((t) => !['pause', 'resume', 'skip'].includes(t.type)),
      ...extra.map((type) => ({ type, urls: [`https://b.example/${name}/${type}`] }))],
  };
};
const breakOf = (...slots: ReturnType<typeof stitched>[]) => record(...slots as never[]) as Record<string, unknown>;

/** The viewer sees each frame this long after its capture. */
const LATENCY_MS = 300;
const FULL = ['loaded', 'impression', 'start', 'firstQuartile', 'midpoint', 'thirdQuartile', 'complete'];

function setup(options: Partial<StitchedOptions> = {}) {
  const player = new FakePlayer();
  const fired: string[] = [], at: number[] = [], refused: string[] = [];
  const ads = new StitchedAds({
    player: player as never, keys, log: () => {}, onRefused: (r) => refused.push(r.reason),
    beacons: {
      send: (e: { urls: string[] }) => { fired.push(new URL(e.urls[0]!).pathname.slice(1)); at.push(player.frameMs! - T0); },
    } as unknown as BeaconSender,
    ...options,
  });
  const run = async (ms: number): Promise<void> => {
    for (let t = 0; t < ms; t += 10) {
      player.frameMs = Date.now() - LATENCY_MS;
      await vi.advanceTimersByTimeAsync(10);
    }
  };
  /** One object of the track: every record in force. */
  const receive = async (...records: Record<string, unknown>[]): Promise<void> => {
    player.emit('event_timeline', { eventType: AD_SIGNAL_EVENT_TYPE, records: records.map((wire) => ({ wire })) });
    await vi.waitFor(async () => { await ads.settled(); });
  };
  return { ads, player, fired, at, refused, run, receive };
}

describe('stitched ads', () => {
  beforeEach(fakeClock);
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('reports a break of two ads, on the frames on screen', async () => {
    const x = setup();
    await x.receive(signed(breakOf(stitched('a', 0, 10), stitched('b', 10, 10))));
    await x.run(5200);
    expect(x.fired).toEqual([]);
    await x.run(1000);
    expect(x.ads.ad).toMatchObject({ name: 'a', index: 0, count: 2, canPause: false, skipInMs: null });
    await x.run(20_000);
    expect(x.fired).toEqual(['pod/podStart', ...FULL.map((e) => `a/${e}`), ...FULL.map((e) => `b/${e}`), 'pod/podEnd']);
    expect(x.at[x.fired.indexOf('a/start')]).toBe(5000);
    expect(x.at[x.fired.indexOf('a/midpoint')]).toBe(10_000);
    expect(x.at[x.fired.indexOf('b/start')]).toBe(15_000);
    expect(x.ads.ad).toBeNull();
  });

  it('tells the next event to come', async () => {
    const x = setup();
    expect(x.ads.next()).toBeNull();
    await x.receive(signed(breakOf(stitched('a', 0, 10))));
    await x.run(1310);
    expect(x.ads.next()).toEqual({ type: 'podStart', inMs: T0 + 5000 - x.player.frameMs! });
    await x.run(6000);
    expect(x.ads.next()).toEqual({ type: 'firstQuartile', inMs: T0 + 7500 - x.player.frameMs! });
    await x.run(12_000);
    expect(x.ads.next()).toBeNull();
  });

  it('asks for the keys again when a record names a new one, once a minute', async () => {
    const good = signed(breakOf(stitched('a', 0, 10)));
    let now: KeyProvision = { keys: [] };
    const refreshKeys = vi.fn(() => Promise.resolve(now));
    const x = setup({ keys: { keys: [] }, refreshKeys });
    await x.receive(good);
    await x.receive(good);
    expect(x.refused).toEqual(['unknown kid ch']);
    expect(refreshKeys).toHaveBeenCalledTimes(1);
    now = keys;
    vi.setSystemTime(T0 + 61_000);
    const later = signed({ ...breakOf(stitched('b', 0, 10)), M: T0 + 70_000 });
    await x.receive(later);
    expect(refreshKeys).toHaveBeenCalledTimes(2);
    expect(x.refused).toHaveLength(1);
    await x.run(12_000);
    expect(x.fired).toContain('b/start');
  });

  it('says so when the catalog has no signaling track, unless it comes soon', async () => {
    const list = (type: string) => ({ text: JSON.stringify({ tracks: [{ name: 't', eventType: type }] }) });
    const a = setup(), b = setup();
    for (const x of [a, b]) x.player.emit('catalog_raw', list('video'));
    b.player.emit('catalog_raw', list(AD_SIGNAL_EVENT_TYPE));
    await vi.advanceTimersByTimeAsync(6000);
    expect(a.refused).toEqual(['no ad-creative track in the catalog']);
    expect(b.refused).toEqual([]);
  });

  it('reports nothing of a record that does not verify', async () => {
    const x = setup();
    await x.receive(breakOf(stitched('a', 0, 10)));
    await x.run(20_000);
    expect(x.refused).toEqual(['no sig']);
    expect(x.fired).toEqual([]);
  });

  it('measures only the ads after the one it joined in', async () => {
    const x = setup();
    vi.setSystemTime(T0 + 9000);
    await x.receive(signed(breakOf(stitched('a', 0, 10), stitched('b', 10, 10))));
    await x.run(20_000);
    expect(x.fired).toEqual(['pod/podStart', ...FULL.map((e) => `b/${e}`), 'pod/podEnd']);
  });

  it('waits for a frame: a page that shows nothing reports nothing', async () => {
    const x = setup();
    await x.receive(signed(breakOf(stitched('a', 0, 10))));
    await vi.advanceTimersByTimeAsync(8000);
    expect(x.fired).toEqual([]);
  });

  it('takes a record that comes with the first frame of the break', async () => {
    const x = setup();
    await x.run(5400);
    await x.receive(signed(breakOf(stitched('a', 0, 10))));
    await x.run(12_000);
    expect(x.fired).toEqual(['pod/podStart', ...FULL.map((e) => `a/${e}`), 'pod/podEnd']);
  });

  it('moves with a correction, and fires nothing twice', async () => {
    const x = setup();
    await x.receive(signed(breakOf(stitched('a', 0, 10), stitched('b', 10, 5))));
    await x.run(5100);
    await x.receive(signed(breakOf(stitched('a', 0.2, 10), stitched('b', 10.2, 5))));
    await x.run(12_000);
    // The break ends early: the last ad is cut, and has no end to report.
    const cut = stitched('b', 10.2, 2);
    cut.tracking = cut.tracking.filter((t) => ['impression', 'start'].includes(t.type));
    await x.receive(signed(breakOf(stitched('a', 0.2, 10), cut)));
    await x.run(10_000);
    expect(x.at[x.fired.indexOf('a/start')]).toBe(5200);
    expect(x.fired.filter((e) => e.startsWith('a/'))).toEqual(FULL.map((e) => `a/${e}`));
    expect(x.fired.filter((e) => e === 'b/start')).toHaveLength(1);
    expect(x.fired).not.toContain('b/complete');
    expect(x.fired.at(-1)).toBe('pod/podEnd');
  });

  it('drops a break whose record is gone before it starts', async () => {
    const x = setup();
    await x.receive(signed(breakOf(stitched('a', 0, 10))));
    await x.run(3000);
    await x.receive();
    await x.run(15_000);
    expect(x.fired).toEqual([]);
  });

  it('keeps a break on screen whose record is gone', async () => {
    const x = setup();
    await x.receive(signed(breakOf(stitched('a', 0, 10))));
    await x.run(7000);
    await x.receive();
    await x.run(10_000);
    expect(x.fired.at(-1)).toBe('pod/podEnd');
  });

  it('does not report what a stall jumped over', async () => {
    const x = setup();
    await x.receive(signed(breakOf(stitched('a', 0, 10))));
    await x.run(6000);
    await vi.advanceTimersByTimeAsync(6000);
    await x.run(6000);
    expect(x.fired).toEqual(['pod/podStart', 'a/loaded', 'a/impression', 'a/start', 'a/thirdQuartile', 'a/complete', 'pod/podEnd']);
  });

  it('reports what the viewer does, only while an ad is on screen', async () => {
    const x = setup();
    await x.receive(signed(breakOf(stitched('a', 0, 10))));
    await x.run(1000);
    x.ads.setSound(true);
    await x.run(5000);
    x.ads.setSound(false); x.ads.setExpanded(true); x.ads.setExpanded(false);
    expect(x.ads.click()).toBe('https://shop.example/');
    x.player.emit('error', { severity: 'fatal', message: 'gone' });
    expect(x.fired.slice(4)).toEqual(['a/mute', 'a/playerExpand', 'a/playerCollapse', 'a/clickTracking', 'a/error']);
    await x.run(12_000);
    expect(x.ads.click()).toBeNull();
  });

  it('goes on with the break on another player, less what was not shown', async () => {
    const x = setup();
    await x.receive(signed(breakOf(stitched('a', 0, 10), stitched('b', 10, 10))));
    await x.run(6000);
    const other = new FakePlayer();
    x.ads.replaceLive(other as never);
    // 8 s without a picture: most of the first ad.
    await vi.advanceTimersByTimeAsync(8000);
    for (let t = 0; t < 12_000; t += 10) {
      other.frameMs = x.player.frameMs = Date.now() - LATENCY_MS;
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(x.fired.filter((e) => e === 'a/start')).toHaveLength(1);
    expect(x.fired).not.toContain('a/midpoint');
    expect(x.fired).toContain('b/complete');
    expect(x.ads.screen).toBe(other);
  });

  it('takes the records of the new player only', async () => {
    const x = setup(), other = new FakePlayer();
    x.ads.replaceLive(other as never);
    await x.receive(signed(breakOf(stitched('a', 0, 10))));
    expect(x.ads.next()).toBeNull();
    other.emit('event_timeline', { eventType: AD_SIGNAL_EVENT_TYPE, records: [{ wire: signed(breakOf(stitched('a', 0, 10))) }] });
    await vi.waitFor(async () => { await x.ads.settled(); });
    other.frameMs = Date.now();
    expect(x.ads.next()).toMatchObject({ type: 'podStart' });
  });
});
