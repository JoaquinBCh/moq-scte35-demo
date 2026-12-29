/**
 * Ad tracking: which events of a slot (or pod) are due, and the requests they
 * make. The events and their types are SVTA 2053's; when one that carries no
 * offset happens follows from its type.
 */
import { openEnvelope, parseTracking, type TrackingEvent } from './ad-signal.js';

/** Quarters of the length of the slot or pod. */
const QUARTERS: Readonly<Record<string, number>> = {
  impression: 0, start: 0, podStart: 0, firstQuartile: 1, midpoint: 2, thirdQuartile: 3, complete: 4, podEnd: 4,
};
/** What the viewer or the player does: it can happen again. */
const REPEATS: ReadonlySet<string> = new Set([
  'mute', 'unmute', 'pause', 'resume', 'playerExpand', 'playerCollapse', 'clickTracking',
]);
/** What happens once, but at no known time. */
const ONCE: ReadonlySet<string> = new Set(['loaded', 'skip', 'error']);

/** Called for each event that happens; it makes the requests. */
export type Fire = (event: TrackingEvent) => void;

/**
 * The events of one slot or pod. Give it the position of the frame on screen
 * as the media plays, and what the viewer does: it fires each event when due,
 * and those with a time only once.
 */
export class EventTracker {
  private readonly fired = new Set<string>();

  constructor(private events: readonly TrackingEvent[], private durationMs: number, private readonly fire: Fire) {}

  /** A corrected record, or a list resolved late: what already fired stays fired. */
  replace(events: readonly TrackingEvent[], durationMs = this.durationMs): void {
    this.events = events;
    this.durationMs = durationMs;
  }

  /** Where in the media an event happens; null for what has no time. */
  dueMs(e: TrackingEvent): number | null {
    if (e.offsetMs !== undefined) return e.offsetMs;
    const quarter = QUARTERS[e.type];
    return quarter === undefined ? null : quarter * this.durationMs / 4;
  }

  /** The first frame shows @p positionMs into the media. An ad that came up
   *  slowly has started, but what it passed over did not play. */
  startAt(positionMs: number): void {
    for (const e of this.due()) {
      if (e.at === 0) this.once(e.event);
      else if (e.at <= positionMs) this.fired.add(this.key(e.event));
    }
  }

  /** The media is at @p positionMs. The events of the very end wait for ended(). */
  at(positionMs: number): void {
    for (const e of this.due()) {
      if (e.at <= positionMs && e.at < this.durationMs) this.once(e.event);
    }
  }

  /** The media played to its end: whatever was left, in order. */
  ended(): void {
    for (const e of this.due()) if (e.at <= this.durationMs) this.once(e.event);
  }

  /** The next event to come, with the media at @p positionMs. */
  next(positionMs: number): { readonly type: string; readonly inMs: number } | null {
    const e = this.due().find(({ event, at }) => at <= this.durationMs && !this.fired.has(this.key(event)));
    return e ? { type: e.event.type, inMs: Math.max(0, e.at - positionMs) } : null;
  }

  /** The viewer or the player did something. */
  action(type: string): void {
    for (const e of this.events) {
      if (e.type !== type || e.offsetMs !== undefined) continue;
      if (REPEATS.has(type)) this.fire(e);
      else if (ONCE.has(type)) this.once(e);
    }
  }

  private due(): { event: TrackingEvent; at: number }[] {
    return this.events
      .map((event) => ({ event, at: this.dueMs(event) }))
      .filter((e): e is { event: TrackingEvent; at: number } => e.at !== null)
      .sort((a, b) => a.at - b.at);
  }

  private key(e: TrackingEvent): string {
    return `${e.type}@${e.offsetMs ?? ''}`;
  }

  private once(e: TrackingEvent): void {
    const key = this.key(e);
    if (this.fired.has(key)) return;
    this.fired.add(key);
    this.fire(e);
  }
}

/** Resolve $remote fields at a random time within this. */
const REMOTE_SPREAD_MS = 1500;

/** $remote.tracking: the events are behind a URL. A whole audience gets the
 *  record at once, so each player asks at a random time. */
export function resolveRemote(
  url: string | undefined, tracker: EventTracker, beacons: BeaconSender, log: (msg: string) => void,
): void {
  if (url === undefined) return;
  window.setTimeout(() => {
    beacons.fetchEvents(url)
      .then((events) => tracker.replace(events))
      .catch((err: unknown) => log(`$remote.tracking: ${(err as Error).message}`));
  }, Math.random() * REMOTE_SPREAD_MS);
}

function until(ms: number): Promise<void> | void {
  const wait = ms - Date.now();
  if (wait > 0) return new Promise((done) => { setTimeout(done, wait); });
}

/** How tracking requests leave the page; given outside MOQ (/api/config). */
export interface BeaconProvision {
  /** Pseudonym of this session, appended to every request. */
  readonly clientId: string;
  /** The hosts the distributor takes tracking on: requests to any other are
   *  not made. The value is null, or where the demo receives them instead. */
  readonly authorities: Readonly<Record<string, string | null>>;
  /** Spread the requests of an audience over this long. */
  readonly jitterMs?: number;
  /** Do everything but the requests. */
  readonly observe?: boolean;
}

/** What became of a request. */
export interface Outcome {
  readonly type: string;
  /** When the event happened. */
  readonly at: number;
  readonly delayMs: number;
  /** blocked: its host is not one of the channel's. observed: not sent. */
  readonly result: 'sent' | 'failed' | 'blocked' | 'observed';
}

export class BeaconSender {
  /** The requests still to make, in the order of their events. */
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly o: BeaconProvision, private readonly log: (msg: string) => void,
    private readonly onOutcome: (o: Outcome) => void = () => {},
  ) {}

  /** The request for a record's URL, or null when its host is not allowed. */
  resolve(url: string, extra: Readonly<Record<string, string>> = {}): string | null {
    const u = new URL(url);
    const to = Object.hasOwn(this.o.authorities, u.origin) ? this.o.authorities[u.origin] : undefined;
    if (u.protocol !== 'https:' || to === undefined) return null;
    u.searchParams.set('cid', this.o.clientId);
    for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, v);
    return to === null ? u.href : `${to}${u.pathname}${u.search}`;
  }

  /** Request each URL of an event. The delay is random; the time of the
   *  event goes along (ts, ms), so nothing is lost by waiting. No request
   *  overtakes an earlier one: podStart goes first and podEnd last (SVTA
   *  2053-1, 4.3.2). */
  send(event: TrackingEvent): void {
    const at = Date.now();
    const tell = (result: Outcome['result']): void =>
      this.onOutcome({ type: event.type, at, delayMs: Date.now() - at, result });
    for (const url of event.urls) {
      const target = this.resolve(url, { ts: String(at) });
      if (target === null) {
        this.log(`${event.type}: ${new URL(url).host} is not a tracking host of this channel, not requested`);
        tell('blocked');
        continue;
      }
      if (this.o.observe) {
        tell('observed');
        continue;
      }
      const due = at + Math.random() * (this.o.jitterMs ?? 0);
      const failed = (why: string): void => {
        this.log(`${event.type}: ${why}`);
        tell('failed');
      };
      this.queue = this.queue.then(() => until(due)).then(() => {
        fetch(target, { mode: 'no-cors', credentials: 'omit', cache: 'no-store', keepalive: true })
          .then((r) => { if (r.type !== 'opaque' && !r.ok) failed(`the endpoint answered ${r.status}`); else tell('sent'); })
          .catch((err: unknown) => failed((err as Error).message));
      });
    }
  }

  /** The events behind a $remote.tracking URL: a trackingEvent envelope. */
  async fetchEvents(url: string): Promise<TrackingEvent[]> {
    const target = this.resolve(url);
    if (target === null) throw new Error(`${new URL(url).host} is not a tracking host of this channel`);
    const r = await fetch(target, { credentials: 'omit', cache: 'no-store' });
    if (!r.ok) throw new Error(`the endpoint answered ${r.status}`);
    const { type, payload } = openEnvelope(await r.json());
    if (type !== 'trackingEvent') throw new Error(`$remote.tracking gave a ${type} envelope`);
    return parseTracking(payload);
  }
}
