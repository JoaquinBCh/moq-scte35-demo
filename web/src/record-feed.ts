/**
 * What the two ad controllers share: the records of a player's ad creative
 * signaling track, verified and in order, and the clock they are timed on.
 */
import type { Player } from '@openmoq/playa';

import { AD_SIGNAL_EVENT_TYPE, parseRecord, type Pod } from './ad-signal.js';
import { kidOf, type KeyProvision, RecordError, verifyRecord } from './record-sig.js';

/** Ask for the keys again at most this often. */
const REFRESH_MS = 60_000;
/** A catalog this old with no ad-creative track in it: there is none. */
const TRACK_WAIT_MS = 5000;

interface TimelineEvent {
  readonly eventType: string;
  readonly records: readonly { readonly wire?: unknown }[];
}

/** The engine under the playa facade emits the parsed timeline records. */
interface TimelineSource {
  on(event: 'event_timeline', cb: (e: TimelineEvent) => void): unknown;
  on(event: 'catalog_raw', cb: (e: { text: string | null }) => void): unknown;
}

/** A record that was not acted on, or (TrackAbsent) none to act on. */
export interface Refusal {
  readonly code: string;
  readonly reason: string;
  readonly kid?: string;
  readonly m?: number;
}

export interface FeedOptions {
  readonly keys: KeyProvision;
  /** The keys as they are now: a record can name one made after this page
   *  loaded. */
  readonly refreshKeys?: () => Promise<KeyProvision>;
  readonly log: (msg: string) => void;
  /** A break of a record that verified; the same one again corrects it. */
  readonly onPod: (pod: Pod, kid: string) => void;
  /** A record that was refused, and why. */
  readonly onRefused?: (refusal: Refusal) => void;
  /** After the records of an object: the breaks that the object holds. */
  readonly onObject?: (pods: ReadonlySet<number>) => void;
}

export class RecordFeed {
  /** Records already looked at, since the track repeats them every second,
   *  and the breaks of each. */
  private readonly seen = new Map<string, readonly number[]>();
  private keys: KeyProvision;
  private refreshedAt = -Infinity;
  /** Refused for a key that can still arrive: tried again, reported once. */
  private readonly unknown = new Set<string>();
  private trackTimer: number | null = null;
  /** One at a time: a correction must not overtake the record it corrects. */
  private queue: Promise<void> = Promise.resolve();
  private player: Player | null = null;

  constructor(player: Player, private readonly o: FeedOptions) {
    this.keys = o.keys;
    this.follow(player);
  }

  /** Take the records from @p player from now on: it replaces the one before.
   *  What was already looked at stays so. */
  follow(player: Player): void {
    this.player = player;
    const engine = (player as unknown as { engine?: TimelineSource }).engine;
    if (!engine) {
      this.o.log('this player does not expose its event timelines');
      return;
    }
    engine.on('event_timeline', (e) => {
      if (e.eventType !== AD_SIGNAL_EVENT_TYPE || this.player !== player) return;
      const records = e.records.map((r) => r.wire as Record<string, unknown>);
      this.queue = this.queue.then(() => this.object(records));
    });
    engine.on('catalog_raw', (e) => { if (this.player === player) this.catalog(e.text); });
  }

  /** With no track the ads still show and nobody reports them, which looks
   *  the same as no viewers. */
  private catalog(text: string | null): void {
    // A delta update has no list of tracks, and the track can come in one.
    if (text?.includes(`"${AD_SIGNAL_EVENT_TYPE}"`)) {
      if (this.trackTimer !== null) window.clearTimeout(this.trackTimer);
      this.trackTimer = null;
    } else if (text?.includes('"tracks"') && this.trackTimer === null) {
      this.trackTimer = window.setTimeout(() => {
        this.o.log('the catalog has no ad creative signaling track: no ad will be reported');
        this.o.onRefused?.({ code: 'TrackAbsent', reason: 'no ad-creative track in the catalog' });
      }, TRACK_WAIT_MS);
    }
  }

  /** Resolves when every record received so far has been dealt with. */
  settled(): Promise<void> {
    return this.queue;
  }

  private async object(records: readonly Readonly<Record<string, unknown>>[]): Promise<void> {
    const held = new Set<number>();
    for (const r of records) for (const m of await this.record(r)) held.add(m);
    this.o.onObject?.(held);
  }

  private async record(record: Readonly<Record<string, unknown>>): Promise<readonly number[]> {
    const text = JSON.stringify(record);
    const known = this.seen.get(text);
    if (known) return known;
    let breaks: number[] = [];
    try {
      const kid = await this.verify(record);
      const pods = parseRecord(record);
      breaks = pods.map((p) => p.m);
      for (const pod of pods) this.o.onPod(pod, kid);
    } catch (err) {
      const code = err instanceof RecordError ? err.code : 'BadRecord';
      const reason = (err as Error).message;
      if (!this.unknown.has(text)) {
        const kid = kidOf(record), m = record['M'];
        this.o.log(`record refused: ${reason}`);
        this.o.onRefused?.({ code, reason, ...(kid === null ? {} : { kid }), ...(typeof m === 'number' ? { m } : {}) });
      }
      if (code === 'UnknownKid' || code === 'KeysUnavailable') {
        this.unknown.add(text);
        if (this.unknown.size > 64) this.unknown.delete(this.unknown.values().next().value!);
        return [];
      }
    }
    this.seen.set(text, breaks);
    if (this.seen.size > 64) this.seen.delete(this.seen.keys().next().value!);
    return breaks;
  }

  /** A key that is not in the set may be a new one: the set is asked for
   *  again, but not each time a record names something unknown. */
  private async verify(record: Readonly<Record<string, unknown>>): Promise<string> {
    try {
      return await verifyRecord(record, this.keys);
    } catch (err) {
      const now = Date.now();
      if (!(err instanceof RecordError) || err.code !== 'UnknownKid' || !this.o.refreshKeys) throw err;
      if (now - this.refreshedAt < REFRESH_MS) throw err;
      this.refreshedAt = now;
      try {
        this.keys = await this.o.refreshKeys();
      } catch (e) {
        throw new RecordError('KeysUnavailable', `the keys could not be loaded: ${(e as Error).message}`);
      }
      this.o.log('the record names a key this page did not have: keys loaded again');
      return verifyRecord(record, this.keys);
    }
  }
}

/** Wall-clock time of the frame on screen, in ms, if the player knows it. */
export function frameTimeMs(p: Player | null): number | null {
  const us = p?.videoPresentation?.frameTimestampUs;
  if (us === null || us === undefined) return null;
  const ms = Number(us / 1000n);
  // A LOC timestamp here is the capture time: anything else is not ours.
  return Math.abs(ms - Date.now()) < 60_000 ? ms : null;
}

/** The next event with a time, for a page that shows it. */
export interface NextEvent {
  readonly type: string;
  readonly inMs: number;
}

export const sooner = (a: NextEvent | null, b: NextEvent | null): NextEvent | null =>
  !a || (b && b.inMs < a.inMs) ? b : a;

export const breakLabel = (m: number): string =>
  `break ${new Date(m).toLocaleTimeString('en-GB', { hour12: false })}`;
