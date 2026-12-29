// The insertion controller with players that only say what is on screen: the
// cases a healthy stream does not show.
import { generateKeyPairSync, sign } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/canvas.js', () => ({ sizeCanvas: () => {} }));

import { InsertionController } from '../src/sgai.js';
import { AD_SIGNAL_EVENT_TYPE } from '../src/ad-signal.js';
import { canonicalize } from '../src/record-sig.js';
import type { BeaconSender } from '../src/tracking.js';

type Handler = (e: Record<string, unknown>) => void;

/** A player whose frame on screen the test sets. */
class FakePlayer {
  readonly handlers = new Map<string, Handler>();
  readonly engine = { on: (ev: string, cb: Handler) => { this.handlers.set(ev, cb); } };
  frameMs: number | null = null;
  seekable = true;
  calls: string[] = [];
  get videoPresentation() { return { frameTimestampUs: this.frameMs === null ? null : BigInt(Math.round(this.frameMs)) * 1000n }; }
  on(ev: string, cb: Handler): void { this.handlers.set(ev, cb); }
  emit(ev: string, e: Record<string, unknown> = {}): void { this.handlers.get(ev)?.(e); }
  load() { return Promise.resolve(); }
  seek(ms: number) { this.calls.push(`seek ${Math.round(ms)}`); return Promise.resolve(); }
  destroy() { this.calls.push('destroy'); return Promise.resolve(); }
  play() { this.calls.push('play'); }
  pause() { this.calls.push('pause'); }
  mute() {}
  unmute() { return Promise.resolve(); }
}

const T0 = Date.UTC(2026, 11, 29, 12);
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const keys = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'ch' } as JsonWebKey & { kid: string }], kid: 'ch' };

function signed(record: Record<string, unknown>): Record<string, unknown> {
  const head = Buffer.from('{"alg":"EdDSA","kid":"ch","b64":false,"crit":["b64"]}').toString('base64url');
  const value = sign(null, Buffer.from(`${head}.${canonicalize(record)}`), privateKey).toString('base64url');
  return { ...record, sig: `${head}..${value}` };
}

const TYPES = ['loaded', 'impression', 'start', 'firstQuartile', 'midpoint', 'thirdQuartile', 'complete', 'pause', 'resume', 'skip', 'error'];
const slot = (name: string, start: number, duration: number) => ({
  type: 'linear', start, duration, skipOffset: 3, identifiers: [{ scheme: 'x', value: name }],
  media: [{ id: name, type: 'application/moqt', uri: `moqt://r/p#msf:ads-${name}--catalog` }],
  tracking: TYPES.map((type) => ({ type, urls: [`https://b.example/${name}/${type}`] })),
});
const record = (...slots: ReturnType<typeof slot>[]) => ({
  M: T0 + 5000, data: { version: 2, type: 'pod', payload: [{
    duration: slots.reduce((n, s) => n + s.duration, 0), slots,
    tracking: ['podStart', 'podEnd'].map((type) => ({ type, urls: [`https://b.example/pod/${type}`] })),
  }] },
});

function setup() {
  const live = new FakePlayer();
  const ads = new Map<string, FakePlayer>();
  const fired: string[] = [], refused: string[] = [];
  const el = () => ({ classList: { add() {}, remove() {} }, appendChild() {}, remove() {} }) as unknown as HTMLElement;
  const controller = new InsertionController({
    live: live as never, liveHost: el(), adHost: el(), keys,
    beacons: { send: (e: { urls: string[] }) => fired.push(new URL(e.urls[0]!).pathname.slice(1)) } as unknown as BeaconSender,
    openPlayer: (_host, media) => { const p = new FakePlayer(); ads.set(media.namespace.split('/')[1]!, p); return p as never; },
    log: () => {}, onRefused: (r) => refused.push(r),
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
    await vi.waitFor(async () => { await (controller as unknown as { queue: Promise<void> }).queue; });
  };
  const ready = (name: string): void => ads.get(name)!.emit('ready', { isLive: false });
  return { controller, live, ads, fired, refused, run, receive, ready };
}

describe('insertion controller', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'], now: T0 });
    vi.stubGlobal('window', globalThis);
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
});
