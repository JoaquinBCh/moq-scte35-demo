/**
 * Ad creative signaling records, as an SGAI player reads them
 * (draft-riedl-moq-ad-creative-signaling-02). A record is a time on the media
 * clock (M) and a SVTA 2053 Version 2 envelope:
 *
 *   {"M": <splice, ms>, "data": {"version": 2, "type": "pod", "payload": [{
 *     "duration": 15, "slots": [{"type": "linear", "start": 0, "duration": 10,
 *       "media": [{"type": ..., "uri": "moqt://HOST/PATH#msf:ads-ads-ad2--catalog"}],
 *       "identifiers": [...], "tracking": [{"type": "start", "urls": [...]}, ...]
 *     }, ...], "tracking": [...]}]}, "sig": "..."}
 *
 * M is in ms; every time in the envelope is in seconds, from the start of
 * what holds it. The record is untrusted input: this keeps what it knows and
 * ignores the rest, as the draft asks.
 */

export const AD_SIGNAL_EVENT_TYPE = 'urn:svta:advertising-wg:ad-creative-signaling';

/** Bounds for a record (12.3 of the draft): past them it is refused. */
const MAX_RECORD_CHARS = 64 * 1024;
const MAX_ITEMS = 64;

export interface TrackingEvent {
  readonly type: string;
  readonly urls: readonly string[];
  /** When it happens, from the start of the slot or pod. Without it, the
   *  type says when. */
  readonly offsetMs?: number;
}

/** Where an ad is: the relay (moqt:// as https://) and the namespace. */
export interface AdMedia {
  readonly relayUrl: string;
  readonly namespace: string;
}

export interface Slot {
  /** Same creative, same place among its repeats: a corrected record for the
   *  same break finds its slots by this. */
  readonly key: string;
  /** What to call the creative: its first identifier. */
  readonly name: string;
  readonly startMs: number;
  readonly durationMs: number;
  /** null: not on MOQ, or not said. */
  readonly media: AdMedia | null;
  readonly tracking: readonly TrackingEvent[];
  /** Resolves to the tracking events, which replace the ones above. */
  readonly remoteTracking?: string;
  readonly skipOffsetMs?: number;
  readonly clickThrough?: string;
  /** Third-party verification scripts it names. This player runs none. */
  readonly verifications: number;
}

export interface Pod {
  /** The splice point on the media clock, in ms. */
  readonly m: number;
  readonly durationMs: number;
  readonly slots: readonly Slot[];
  readonly tracking: readonly TrackingEvent[];
  readonly remoteTracking?: string;
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function list(v: unknown, what: string): unknown[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new Error(`${what} is not a list`);
  if (v.length > MAX_ITEMS) throw new Error(`${what} has ${v.length} items`);
  return v;
}

/** A MediaTime (seconds) in ms. */
function mediaTime(v: unknown, what: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new Error(`${what} is not a time`);
  return Math.round(v * 1000);
}

/** https URLs only: anything else in a record is dropped. */
export function httpsUrl(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  try {
    return new URL(v).protocol === 'https:' ? v : undefined;
  } catch {
    return undefined;
  }
}

export function parseTracking(v: unknown): TrackingEvent[] {
  return list(v, 'tracking').filter(isObj).flatMap((e) => {
    const urls = list(e['urls'], 'urls').map(httpsUrl).filter((u) => u !== undefined);
    if (typeof e['type'] !== 'string' || urls.length === 0) return [];
    return [{
      type: e['type'], urls,
      ...(e['offset'] === undefined ? {} : { offsetMs: mediaTime(e['offset'], 'offset') }),
    }];
  });
}

/**
 * An MSF URL (draft-ietf-moq-msf-02, 11.1) that points at a catalog:
 * moqt://HOST/PATH#msf:NAMESPACE--catalog, with the namespace fields split by
 * "-" and other bytes as ".xx".
 */
export function parseMsfUrl(uri: unknown): AdMedia | null {
  if (typeof uri !== 'string') return null;
  const m = /^moqt:\/\/([^#]+)#msf:([A-Za-z0-9_.-]+?)--catalog(?:&.*)?$/i.exec(uri);
  if (!m) return null;
  const field = (s: string): string => decodeURIComponent(s.replace(/\.([0-9a-f]{2})/g, '%$1'));
  try {
    return { relayUrl: new URL(`https://${m[1]}`).href, namespace: m[2]!.split('-').map(field).join('/') };
  } catch {
    return null;
  }
}

function remoteTracking(o: Obj): { remoteTracking?: string } {
  const uri = isObj(o['$remote']) ? httpsUrl(o['$remote']['tracking']) : undefined;
  return uri === undefined ? {} : { remoteTracking: uri };
}

function parseSlots(v: unknown, seen: Map<string, number>): Slot[] {
  return list(v, 'slots').filter(isObj).map((s, i) => {
    const ids = list(s['identifiers'], 'identifiers').filter(isObj);
    const id = ids.map((x) => `${String(x['scheme'])}=${String(x['value'])}`).join('|');
    const repeat = seen.get(id) ?? 0;
    seen.set(id, repeat + 1);
    const media = list(s['media'], 'media').filter(isObj).map((r) => parseMsfUrl(r['uri'])).find((r) => r !== null);
    const click = httpsUrl(s['clickThrough']);
    return {
      key: `${id}#${repeat}`,
      name: typeof ids[0]?.['value'] === 'string' ? ids[0]['value'] : `slot ${i + 1}`,
      startMs: mediaTime(s['start'] ?? 0, 'start'),
      durationMs: mediaTime(s['duration'], 'duration'),
      media: media ?? null,
      tracking: parseTracking(s['tracking']),
      ...remoteTracking(s),
      ...(s['skipOffset'] === undefined ? {} : { skipOffsetMs: mediaTime(s['skipOffset'], 'skipOffset') }),
      ...(click === undefined ? {} : { clickThrough: click }),
      verifications: list(s['verifications'], 'verifications').length,
    };
  });
}

/** Check the envelope and return its payload objects. */
export function openEnvelope(data: unknown): { type: string; payload: Obj[] } {
  if (!isObj(data) || data['version'] !== 2) throw new Error('not a Version 2 envelope');
  const features = isObj(data['features']) ? data['features'] : {};
  for (const [flag, on] of Object.entries(features))
    if (on === true && flag !== 'remoteFields') throw new Error(`feature ${flag} not supported`);
  const payload = list(data['payload'], 'payload').filter(isObj);
  if (typeof data['type'] !== 'string' || payload.length === 0) throw new Error('empty envelope');
  return { type: data['type'], payload };
}

/**
 * The breaks a record announces. A "pod" envelope is one; a "slot" envelope
 * is a break with that slot alone, placed by the record's index. Throws when
 * the record is malformed or is of a kind that has no ad to play: tracking
 * events or verifications on their own describe media that is already in the
 * stream (SSAI).
 */
export function parseRecord(record: Readonly<Obj>): Pod[] {
  if (JSON.stringify(record).length > MAX_RECORD_CHARS) throw new Error('record too long');
  // T (wall clock) and M (media time) are the same clock on this stream: its
  // timestamps are the time of capture.
  const m = record['M'] ?? record['T'];
  if (typeof m !== 'number' || !Number.isFinite(m)) throw new Error('no M or T index');
  const { type, payload } = openEnvelope(record['data']);
  if (type === 'slot') {
    return parseSlots(payload, new Map()).map((s) => ({
      m: m + s.startMs, durationMs: s.durationMs, slots: [{ ...s, startMs: 0 }], tracking: [],
    }));
  }
  if (type !== 'pod') throw new Error(`a ${type} envelope has no ad to play`);
  return payload.map((p) => ({
    m: m + mediaTime(p['start'] ?? 0, 'start'),
    durationMs: mediaTime(p['duration'], 'duration'),
    slots: parseSlots(p['slots'], new Map()).sort((a, b) => a.startMs - b.startMs),
    tracking: parseTracking(p['tracking']),
    ...remoteTracking(p),
  }));
}
