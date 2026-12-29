// The player's side of ad creative signaling, against the draft's own test
// vectors. Run with scripts/test.sh.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseMsfUrl, parseRecord, type TrackingEvent } from '../src/ad-signal.js';
import { canonicalize, verifyRecord } from '../src/record-sig.js';
import { BeaconSender, EventTracker } from '../src/tracking.js';
// @ts-expect-error plain JavaScript, shared with the dev server
import { beaconEndpoint } from '../beacons.mjs';
import { FailureReporter } from '../src/failure-report.js';
import { fillMacros } from '../vendors.mjs';

type Rec = Record<string, unknown>;
const load = (name: string): Rec => JSON.parse(readFileSync(new URL(`./vectors/${name}.json`, import.meta.url), 'utf8')) as Rec;
const { keys } = load('test-jwks') as { keys: JsonWebKey[] };
const SIGNED_AT = Date.UTC(2026, 10, 5);

describe('record signature', () => {
  it('accepts the signed vectors, with members in any order', async () => {
    for (const name of ['signed-pod', 'signed-pod-iat', 'worked-example'])
      expect(await verifyRecord(load(name), { keys })).toBe('test-2026-11');
    const { M, data, sig } = load('signed-pod');
    expect(await verifyRecord({ sig, data, M }, { keys })).toBe('test-2026-11');
  });

  it('refuses a record that changed, or with no signature', async () => {
    const r = load('signed-pod');
    await expect(verifyRecord({ ...r, M: 60001 }, { keys })).rejects.toThrow('does not verify');
    const { sig: _, ...bare } = r;
    await expect(verifyRecord(bare, { keys })).rejects.toThrow('no sig');
  });

  it('refuses other algorithms, keys and channels', async () => {
    const r = load('signed-pod');
    const [head, value] = (r['sig'] as string).split('..') as [string, string];
    const header = JSON.parse(atob(head)) as Rec;
    const withHeader = (h: Rec): Rec => ({ ...r, sig: `${btoa(JSON.stringify(h)).replace(/=+$/, '')}..${value}` });
    await expect(verifyRecord(withHeader({ ...header, alg: 'none' }), { keys })).rejects.toThrow('not permitted');
    await expect(verifyRecord(withHeader({ ...header, alg: 'HS256' }), { keys })).rejects.toThrow('not permitted');
    await expect(verifyRecord(withHeader({ ...header, crit: ['b64', 'iat'] }), { keys })).rejects.toThrow('unencoded');
    await expect(verifyRecord(r, { keys: [] })).rejects.toThrow('unknown kid');
    await expect(verifyRecord(r, { keys, kid: 'other-channel' })).rejects.toThrow("not this channel's");
  });

  it('holds a record to its age', async () => {
    const r = load('signed-pod-iat');
    const age = { keys, maxAgeSec: 600, clockSkewSec: 30 };
    const iat = (JSON.parse(atob((r['sig'] as string).split('..')[0]!)) as { iat: number }).iat * 1000;
    await expect(verifyRecord(r, age, iat + 599_000)).resolves.toBeTruthy();
    await expect(verifyRecord(r, age, iat + 601_000)).rejects.toThrow('ago');
    await expect(verifyRecord(r, age, iat - 31_000)).rejects.toThrow('future');
    await expect(verifyRecord(load('signed-pod'), age, SIGNED_AT)).rejects.toThrow('iat');
  });

  it('writes numbers and members as RFC 8785 does', () => {
    expect(canonicalize({ b: 10.0, a: [0.5, 'é"', null], B: { z: true } })).toBe('{"B":{"z":true},"a":[0.5,"é\\"",null],"b":10}');
  });
});

describe('records', () => {
  it('reads the worked example, $remote included', () => {
    const [pod] = parseRecord(load('worked-example'));
    expect(pod).toMatchObject({ m: 480500, durationMs: 45045 });
    expect(pod!.slots.map((s) => [s.name, s.startMs, s.durationMs, s.verifications])).toEqual([
      ['ABCD1234567H', 0, 30030, 1], ['972c79e1-2363-403e-9287-a0fa4323c389', 30030, 15015, 0]]);
    expect(pod!.slots[1]!.remoteTracking).toBe('https://beacons.example.net/c/9d41c7/trk');
    expect(pod!.tracking.map((e) => e.type)).toEqual(['podStart', 'podEnd']);
  });

  it('takes a slot envelope as a break, and refuses what has no ad', () => {
    const [pod] = parseRecord(load('slot'));
    expect(pod!.slots).toHaveLength(1);
    expect(() => parseRecord(load('tracking-event'))).toThrow('no ad to play');
  });

  const record = (slot: Rec, envelope: Rec = {}): Rec =>
    ({ M: 1000, data: { version: 2, type: 'pod', payload: [{ duration: 10, slots: [{ start: 0, duration: 10, ...slot }] }], ...envelope } });

  it('keeps https URLs only and ignores what it does not know', () => {
    const [pod] = parseRecord(record({
      surprise: 1, clickThrough: 'javascript:alert(1)',
      tracking: [{ type: 'start', urls: ['http://a.example/x', 'https://a.example/y'] }, { type: 'complete', urls: ['nope'] }],
    }));
    expect(pod!.slots[0]!.tracking).toEqual([{ type: 'start', urls: ['https://a.example/y'] }]);
    expect(pod!.slots[0]!.clickThrough).toBeUndefined();
  });

  it('refuses a feature it does not support, and Version 1', () => {
    expect(() => parseRecord(record({}, { features: { other: true } }))).toThrow('not supported');
    expect(parseRecord(record({}, { features: { other: false, remoteFields: true } }))).toHaveLength(1);
    expect(() => parseRecord(record({}, { version: 1 }))).toThrow('Version 2');
  });

  it('tells apart two showings of one creative', () => {
    const slot = { start: 0, duration: 5, identifiers: [{ scheme: 's', value: 'x' }] };
    const [pod] = parseRecord({ M: 0, data: { version: 2, type: 'pod', payload: [{ duration: 10, slots: [slot, { ...slot, start: 5 }] }] } });
    expect(new Set(pod!.slots.map((s) => s.key)).size).toBe(2);
  });

  it('finds an ad by its MSF URL', () => {
    expect(parseMsfUrl('moqt://localhost:4433/moq-relay#msf:ads-ads-ad2--catalog'))
      .toEqual({ relayUrl: 'https://localhost:4433/moq-relay', namespace: 'ads/ads/ad2' });
    expect(parseMsfUrl('moqt://h/p?a=1#msf:a.2db-caf.c3.a9--catalog&connection=wt')).toMatchObject({ namespace: 'a-b/café' });
    for (const bad of ['https://h/x.mp4', 'moqt://h/p', 'moqt://h/p#msf:a-b--video', 7]) expect(parseMsfUrl(bad)).toBeNull();
  });
});

describe('events', () => {
  const ev = (type: string, offsetMs?: number): TrackingEvent =>
    ({ type, urls: ['https://a.example/'], ...(offsetMs === undefined ? {} : { offsetMs }) });
  const track = (events: TrackingEvent[], ms = 10_000) => {
    const fired: string[] = [];
    return { fired, t: new EventTracker(events, ms, (e) => fired.push(e.type)) };
  };
  const all = ['loaded', 'impression', 'start', 'firstQuartile', 'midpoint', 'thirdQuartile', 'complete', 'mute', 'skip', 'error']
    .map((x) => ev(x));

  it('fires each timed event once, in order, when due', () => {
    const { fired, t } = track([...all, ev('progress', 2000)]);
    t.startAt(20);
    t.at(1999); expect(fired).toEqual(['impression', 'start']);
    t.at(2000); t.at(2500); t.at(2500); expect(fired.slice(2)).toEqual(['progress', 'firstQuartile']);
    t.at(7500); expect(fired.slice(4)).toEqual(['midpoint', 'thirdQuartile']);
    t.at(10_050); expect(fired).not.toContain('complete');
    t.ended(); t.ended(); expect(fired.slice(6)).toEqual(['complete']);
  });

  it('does not count what a slow start passed over', () => {
    const { fired, t } = track(all);
    t.startAt(3000); t.at(5000);
    expect(fired).toEqual(['impression', 'start', 'midpoint']);
  });

  it('never completes an ad that was cut', () => {
    const { fired, t } = track([ev('start'), ev('firstQuartile', 2500)], 5000);
    t.startAt(0); t.at(5000); t.ended();
    expect(fired).toEqual(['start', 'firstQuartile']);
  });

  it('repeats what a viewer can repeat, and only that', () => {
    const { fired, t } = track(all);
    for (const a of ['mute', 'mute', 'skip', 'skip', 'complete', 'unknown']) t.action(a);
    expect(fired).toEqual(['mute', 'mute', 'skip']);
  });

  it('keeps what fired across a corrected record', () => {
    const { fired, t } = track(all);
    t.startAt(0); t.at(2500);
    t.replace(all, 8000); t.at(4000);
    expect(fired).toEqual(['impression', 'start', 'firstQuartile', 'midpoint']);
  });
});

describe('beacons', () => {
  afterEach(() => vi.unstubAllGlobals());
  const sender = (authorities: Record<string, string | null>) => new BeaconSender({ clientId: 'me.x', authorities }, () => {});

  it('goes only to the hosts it was given', () => {
    const s = sender({ 'https://b.example': '/api/beacons', 'https://real.example': null });
    expect(s.resolve('https://b.example/c/1/start', { ts: '5' })).toBe('/api/beacons/c/1/start?cid=me.x&ts=5');
    expect(s.resolve('https://real.example/x?a=1')).toBe('https://real.example/x?a=1&cid=me.x');
    for (const bad of ['https://evil.example/', 'http://real.example/x', 'https://real.example:8443/'])
      expect(s.resolve(bad)).toBeNull();
  });

  it('keeps the order of the events, whatever the delay of each', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', (url: string) => { asked.push(url.split('?')[0]!); return Promise.resolve(new Response()); });
    const delays = [0.9, 0.1, 0.5, 0];
    vi.spyOn(Math, 'random').mockImplementation(() => delays.shift()!);
    const s = new BeaconSender({ clientId: 'me.x', authorities: { 'https://b.example': '' }, jitterMs: 40 }, () => {});
    const types = ['podStart', 'loaded', 'start', 'podEnd'];
    for (const type of types) s.send({ type, urls: [`https://b.example/${type}`] });
    expect(asked).toEqual([]);
    await vi.waitFor(() => expect(asked).toEqual(types.map((t) => `/${t}`)));
    vi.restoreAllMocks();
  });

  it('resolves $remote.tracking to trackingEvent envelopes only', async () => {
    const answer = (type: string) => vi.stubGlobal('fetch', () => Promise.resolve(Response.json(
      { version: 2, type, payload: [{ type: 'start', urls: ['https://b.example/s'] }] })));
    const s = sender({ 'https://b.example': '/api/beacons' });
    answer('trackingEvent');
    expect(await s.fetchEvents('https://b.example/trk')).toEqual([{ type: 'start', urls: ['https://b.example/s'] }]);
    answer('slot');
    await expect(s.fetchEvents('https://b.example/trk')).rejects.toThrow('slot envelope');
  });

  it('takes known capabilities from clients it named, once each', () => {
    const got: { client: string; again: boolean; clients: number }[] = [];
    const e = beaconEndpoint((b: { client: string; again: boolean; clients: number }) => got.push(b));
    const cap = '0123456789abcdef', a = e.newClientId() as string, b = e.newClientId() as string;
    e.issue({ [cap]: 'ad1' }, Date.now());
    const get = (cid: string, c = cap): number => e.receive(`/c/${c}/start?cid=${cid}&ts=1`) as number;
    expect([get(a), get(a), get(b)]).toEqual([204, 204, 204]);
    expect(got.map((x) => [x.again, x.clients])).toEqual([[false, 1], [true, 1], [false, 2]]);
    expect(get(a, 'ffffffffffffffff')).toBe(404);
    expect([get('forged.x'), get(`x${a}`), get('')]).toEqual([403, 403, 403]);
    expect(e.receive('/etc/passwd')).toBe(400);
  });

  it('counts viewers apart from the server, and holds one set of vendor requests for each', () => {
    const e = beaconEndpoint(() => {});
    const pod = 'aaaaaaaaaaaaaaaa', ad = 'bbbbbbbbbbbbbbbb', a = e.newClientId() as string, b = e.newClientId() as string;
    e.issue({ [pod]: 'pod', [ad]: 'ad2' }, Date.now(), 'ch/one', 1000);
    for (const cid of [a, a, b]) e.receive(`/c/${ad}/impression?cid=${cid}&ts=1`, 'UA/1 (x)');
    e.receive(`/c/${pod}/podStart?cid=${a}&ts=1`);
    e.aired(ad, 'impression');
    e.aired('ffffffffffffffff', 'impression');
    const s = e.stats('ch/one');
    expect(s.events['impression']).toEqual({ requests: 3, viewers: 2, server: 1, held: 16 });
    expect(s.events['podStart']).toEqual({ requests: 1, viewers: 1, server: 0, held: 0 });
    expect(s.breaks[0]!.rows.map((r) => [r.index, r.name])).toEqual([[-1, 'pod'], [0, 'ad2']]);
    const held = s.recent.find((r) => r.event === 'impression' && r.held)!.example as string;
    expect(held).toMatch(/&ad=urn%3Acom%3Aexample%3Aads%3Aid%20ad2&pos=1&t=1970-01-01T00%3A00%3A00\.001Z&cb=\d{8}&ua=UA%2F1%20\(x\)$/);
    expect(e.stats('ch/two').events).toEqual({});
    e.reset();
    expect(e.stats(null).events).toEqual({});
    expect(e.receive(`/c/${ad}/start?cid=${a}`)).toBe(204);
  });

  it('fills in the VAST macros it knows, and says so of the rest', () => {
    expect(fillMacros('https://v.example/?a=[A]&b=[GDPRCONSENT]', { A: 'x y&z' })).toBe('https://v.example/?a=x%20y%26z&b=-1');
  });

  it('takes failure reports from known clients, up to a limit', () => {
    const e = beaconEndpoint(() => {});
    const cid = e.newClientId() as string;
    const say = (code: string, who = cid): number => e.receive(`/sig?channel=ch&code=${code}&cid=${who}`) as number;
    expect([say('BadSignature'), say('<b>'), say('Stale', 'forged.x')]).toEqual([204, 204, 403]);
    for (let i = 0; i < 48; i++) say('Stale');
    expect(say('Stale')).toBe(429);
    expect(e.stats('').reports).toMatchObject({ total: 50, dropped: 1, byCode: { BadSignature: 1, Other: 1, Stale: 48 } });
  });

  it('says what became of each request, and sends none when it only observes', async () => {
    const asked = vi.fn((url: string) => Promise.resolve(new Response(null, { status: url.includes('/bad') ? 404 : 204 })));
    vi.stubGlobal('fetch', asked);
    const got: string[] = [];
    const make = (observe: boolean) => new BeaconSender(
      { clientId: 'me.x', authorities: { 'https://b.example': '/api' }, observe }, () => {}, (o) => got.push(`${o.type} ${o.result}`));
    const events = [['ok', 'https://b.example/ok'], ['bad', 'https://b.example/bad'], ['evil', 'https://evil.example/']] as const;
    for (const [type, url] of events) make(false).send({ type, urls: [url] });
    await vi.waitFor(() => expect(got.sort()).toEqual(['bad failed', 'evil blocked', 'ok sent']));
    got.length = 0;
    for (const [type, url] of events) make(true).send({ type, urls: [url] });
    expect(got).toEqual(['ok observed', 'bad observed', 'evil blocked']);
    expect(asked).toHaveBeenCalledTimes(2);
  });

  it('reports each refused record once, whatever the track repeats', () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', (url: string) => { asked.push(url); return Promise.resolve(new Response()); });
    const r = new FailureReporter('/api/beacons/sig', 'ads/live/x', 'me.x');
    for (const m of [1, 1, 2]) r.report({ code: 'Stale', reason: 'old', kid: 'k', m });
    r.report({ code: 'TrackAbsent', reason: 'none' });
    expect(asked[0]).toBe('/api/beacons/sig?channel=ads%2Flive%2Fx&code=Stale&kid=k&m=1&cid=me.x');
    expect([asked.length, r.count]).toEqual([3, 3]);
    for (let m = 0; m < 80; m++) r.report({ code: 'Stale', reason: 'old', m });
    expect(asked.length).toBe(50);
  });
});
