/**
 * Server-guided ad insertion, the player's side.
 *
 * The SGAI broadcast carries, next to its video and audio, an ad creative
 * signaling track (ad-signal.ts): one signed record per break, with the ads,
 * their slots and the tracking requests of each. A record that does not
 * verify is not acted on at all: here it does not only say what to measure,
 * it also says what to play.
 *
 * An ad is a broadcast of its own; its catalog says which kind:
 *
 *  - VOD (isLive false): the ad sits whole in the relay's cache. The
 *    controller opens it a few seconds ahead, paused, and when the live
 *    frame on screen reaches the slot it plays it from the start (a seek, a
 *    FETCH from the relay), or from where the ad should be for a viewer
 *    who arrived late.
 *  - live: the ad origin starts it at the slot's start. The controller
 *    subscribes a few seconds ahead and shows its first frame: it left the
 *    origin when the live frame at the splice point did, so both reach the
 *    screen with the same delay.
 *
 * Either way the ad is shown on its first frame, the live player keeps
 * playing underneath, hidden and silent, and comes back at the end of the
 * break at the live edge. A viewer who pauses an ad delays the rest of the
 * break by that long.
 *
 * A player that does not know this eventType (the stock moq-playa) plays
 * the live stream and never sees the ads.
 */
import type { Player } from '@openmoq/playa';

import { AD_SIGNAL_EVENT_TYPE, type AdMedia, parseRecord, type Pod, type Slot, type TrackingEvent } from './ad-signal.js';
import { sizeCanvas } from './canvas.js';
import { type KeyProvision, verifyRecord } from './record-sig.js';
import { type BeaconSender, EventTracker } from './tracking.js';

/** Open the ad's player this long before its start. */
const PRELOAD_MS = 3000;
/** Wait this long for the next ad, or for one that stopped, before going
 *  back to live. */
const GRACE_MS = 1500;
/** How often the controller looks at the frames on screen. */
const TICK_MS = 10;
/** A viewer who gets the record this long into an ad joined late: that ad
 *  is played but not measured, and the ones after it are. */
const LATE_JOIN_MS = 1000;
/** An ad replaced this close to its end played whole. */
const END_TOLERANCE_MS = 250;
/** A frame stands for at most this long: past it, the media has stalled. */
const FRAME_HOLD_MS = 100;
/** Resolve $remote fields at a random time within this of the preload. */
const REMOTE_SPREAD_MS = 1500;

interface TimelineEvent {
  readonly eventType: string;
  readonly records: readonly { readonly wire?: unknown }[];
}

/** The engine under the playa facade emits the parsed timeline records. */
interface TimelineSource {
  on(event: 'event_timeline', cb: (e: TimelineEvent) => void): unknown;
}

/** What the controller does, for a page that shows it (the flow page). */
export interface AdEvent {
  readonly kind: 'loaded' | 'fetch' | 'screen' | 'live';
  readonly name: string;
  readonly vod?: boolean;
  /** fetch: where in the ad it starts, in ms. */
  readonly offsetMs?: number;
}

/** The ad on screen, for the page's controls. */
export interface AdState {
  readonly name: string;
  readonly index: number;
  readonly count: number;
  readonly paused: boolean;
  /** Only a VOD ad can be paused: a live one goes on without the viewer. */
  readonly canPause: boolean;
  /** Time until the viewer can skip it; null when it cannot be skipped. */
  readonly skipInMs: number | null;
  readonly clickThrough: string | null;
}

export interface ControllerOptions {
  readonly live: Player;
  readonly liveHost: HTMLElement;
  readonly adHost: HTMLElement;
  readonly keys: KeyProvision;
  readonly beacons: BeaconSender;
  /** A muted, paused player for an ad. */
  readonly openPlayer: (host: HTMLElement, media: AdMedia) => Player;
  readonly log: (msg: string) => void;
  /** A record that verified: a new break, or a correction of one. */
  readonly onBreak?: (pod: Pod, kid: string) => void;
  /** A record that was refused, and why. */
  readonly onRefused?: (reason: string) => void;
  /** A tracking event happened: its requests are on their way. */
  readonly onTracking?: (event: TrackingEvent) => void;
  readonly onEvent?: (e: AdEvent) => void;
}

interface Break {
  pod: Pod;
  readonly tracker: EventTracker;
  slots: AdSlot[];
  /** How far the viewer's pauses moved the break. */
  delayMs: number;
  /** Paused: the time it stopped at, on the live clock. */
  pausedAt: number | null;
  started: boolean;
  /** The last ad shown got to its last frame: not skipped, not cut short. */
  playedOut: boolean;
}

interface AdSlot {
  readonly brk: Break;
  slot: Slot;
  readonly tracker: EventTracker;
  host: HTMLElement | null;
  player: Player | null;
  /** From the ad's catalog: null until it arrives. */
  vod: boolean | null;
  /** The VOD ad's seek is out. */
  sought: boolean;
  shown: boolean;
  /** Joined late: play it, do not measure it. */
  late: boolean;
  done: boolean;
  /** The frame on screen, and when it got there. */
  frame: { readonly ms: number; readonly since: number } | null;
}

const label = (m: number): string => `break ${new Date(m).toLocaleTimeString('en-GB', { hour12: false })}`;

export class InsertionController {
  /** Records already looked at: the track repeats them every second. */
  private readonly seen = new Set<string>();
  private readonly finished = new Set<number>();
  private readonly breaks = new Map<number, Break>();
  private onAir: AdSlot | null = null;
  private soundOn = false;
  private ticker: number | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly o: ControllerOptions) {
    const engine = (o.live as unknown as { engine?: TimelineSource }).engine;
    if (!engine) {
      o.log('this player does not expose its event timelines');
      return;
    }
    engine.on('event_timeline', (e) => {
      if (e.eventType !== AD_SIGNAL_EVENT_TYPE) return;
      for (const r of e.records) this.receive(r.wire as Record<string, unknown>);
    });
  }

  // ─── records ─────────────────────────────────────────────────────

  private receive(record: Readonly<Record<string, unknown>>): void {
    const text = JSON.stringify(record);
    if (this.seen.has(text)) return;
    this.seen.add(text);
    if (this.seen.size > 64) this.seen.delete(this.seen.values().next().value!);
    // One at a time: a correction must not overtake the record it corrects.
    this.queue = this.queue.then(async () => {
      try {
        const kid = await verifyRecord(record, this.o.keys);
        for (const pod of parseRecord(record)) this.schedule(pod, kid);
      } catch (err) {
        const why = (err as Error).message;
        this.o.log(`record refused: ${why}`);
        this.o.onRefused?.(why);
      }
    });
  }

  private schedule(pod: Pod, kid: string): void {
    const now = this.clock();
    if (this.finished.has(pod.m) || pod.m + pod.durationMs <= now) return;
    const known = this.breaks.get(pod.m);
    if (known) {
      this.correct(known, pod);
      this.o.log(`${label(pod.m)}: corrected record`);
    } else {
      const brk: Break = {
        pod, slots: [], delayMs: 0, pausedAt: null, started: false, playedOut: false,
        tracker: new EventTracker(pod.tracking, pod.durationMs, this.fire),
      };
      brk.slots = pod.slots.map((s) => this.newSlot(brk, s));
      this.breaks.set(pod.m, brk);
      this.resolveRemote(pod.remoteTracking, brk.tracker);
      this.o.log(`${label(pod.m)}: ${pod.slots.length} ad(s), ${pod.durationMs / 1000} s, ` +
        `starts in ${((pod.m - now) / 1000).toFixed(1)} s`);
      this.ticker ??= window.setInterval(() => this.tick(), TICK_MS);
    }
    this.o.onBreak?.(pod, kid);
  }

  /** Another record for the same break replaces it, except what already
   *  happened: the ad on screen stays, and no event fires twice. */
  private correct(brk: Break, pod: Pod): void {
    brk.pod = pod;
    brk.tracker.replace(pod.tracking, pod.durationMs);
    const old = brk.slots;
    brk.slots = pod.slots.map((s) => {
      const same = old.find((x) => x.slot.key === s.key);
      if (!same) return this.newSlot(brk, s);
      same.slot = s;
      same.tracker.replace(s.tracking, s.durationMs);
      return same;
    });
    for (const s of old) {
      if (brk.slots.includes(s)) continue;
      if (s === this.onAir) brk.slots.unshift(s);
      else this.close(s);
    }
  }

  private newSlot(brk: Break, slot: Slot): AdSlot {
    return {
      brk, slot, tracker: new EventTracker(slot.tracking, slot.durationMs, this.fire), host: null, player: null,
      vod: null, sought: false, shown: false, late: this.breakTime(brk) - slot.startMs > LATE_JOIN_MS, done: false,
      frame: null,
    };
  }

  private readonly fire = (event: TrackingEvent): void => {
    this.o.beacons.send(event);
    this.o.onTracking?.(event);
  };

  /** $remote.tracking: the events are behind a URL. A whole audience gets
   *  the record at once, so each player asks at a random time. */
  private resolveRemote(url: string | undefined, tracker: EventTracker): void {
    if (url === undefined) return;
    window.setTimeout(() => {
      this.o.beacons.fetchEvents(url)
        .then((events) => tracker.replace(events))
        .catch((err: unknown) => this.o.log(`$remote.tracking: ${(err as Error).message}`));
    }, Math.random() * REMOTE_SPREAD_MS);
  }

  // ─── clocks ──────────────────────────────────────────────────────

  /** The media clock: the live frame on screen, or the wall clock. */
  private clock(): number {
    return this.frameTimeMs(this.o.live) ?? Date.now();
  }

  /** Where a break is, from its start. It stands still while paused. */
  private breakTime(brk: Break): number {
    return (brk.pausedAt ?? this.clock()) - brk.delayMs - brk.pod.m;
  }

  /** Wall-clock time of the frame on screen, in ms, if the player knows it. */
  private frameTimeMs(p: Player | null): number | null {
    const us = p?.videoPresentation?.frameTimestampUs;
    if (us === null || us === undefined) return null;
    const ms = Number(us / 1000n);
    // A LOC timestamp here is the capture time: anything else is not ours.
    return Math.abs(ms - Date.now()) < 60_000 ? ms : null;
  }

  /** How far into its slot the ad on screen is. A frame counts until the
   *  next one is due, so the last one reaches the end of the ad. */
  private position(s: AdSlot): number {
    const us = s.player?.videoPresentation?.frameTimestampUs;
    if (us !== null && us !== undefined) {
      const raw = Number(us / 1000n);
      // A VOD ad's frames carry its media time; a live one's, the wall clock.
      const ms = s.vod ? raw : raw - s.brk.pod.m - s.slot.startMs;
      if (s.frame?.ms !== ms) s.frame = { ms, since: performance.now() };
    }
    if (!s.frame) return Math.max(0, this.breakTime(s.brk) - s.slot.startMs);
    const held = s.brk.pausedAt === null ? performance.now() - s.frame.since : 0;
    return s.frame.ms + Math.min(held, FRAME_HOLD_MS);
  }

  // ─── the break ───────────────────────────────────────────────────

  private tick(): void {
    for (const brk of [...this.breaks.values()]) {
      const t = this.breakTime(brk);
      for (const s of [...brk.slots]) if (!s.done) this.step(s, t);
      if (brk.started) brk.tracker.at(t);
      if (brk.slots.every((s) => s.done)) this.endBreak(brk);
    }
    if (this.breaks.size === 0 && this.ticker !== null) {
      window.clearInterval(this.ticker);
      this.ticker = null;
    }
  }

  private step(s: AdSlot, t: number): void {
    const end = s.slot.startMs + s.slot.durationMs;
    if (s.shown) {
      this.play(s, t);
    } else if (t >= end) {
      // An ad that never showed (its origin is down) must not hold the slot.
      if (s.player) this.fail(s, 'sent nothing');
      else this.close(s);
    } else if (!s.player && t >= s.slot.startMs - PRELOAD_MS) {
      this.preload(s);
    } else if (s.vod && !s.sought && t >= s.slot.startMs && s.player?.seekable) {
      this.startVod(s, t);
    }
  }

  /** The ad on screen: its events, and its end. */
  private play(s: AdSlot, t: number): void {
    if (s.brk.pausedAt !== null) return;
    const pos = this.position(s);
    if (!s.late) s.tracker.at(pos);
    const { startMs, durationMs } = s.slot;
    if (pos < durationMs && t < startMs + durationMs + GRACE_MS) return;
    // Over, or stalled. Hold the last frame while the next ad comes up.
    const next = s.brk.slots.find((n) => !n.done && !n.shown);
    if (next && t < next.slot.startMs + GRACE_MS) {
      if (!s.late && pos >= durationMs) s.tracker.ended();
      return;
    }
    this.leave(s);
  }

  private preload(s: AdSlot): void {
    if (!s.slot.media) {
      this.o.log(`${s.slot.name}: the record gives no MOQ URL for it, skipped`);
      this.close(s);
      return;
    }
    s.host = document.createElement('div');
    s.host.className = 'ad-layer';
    this.o.adHost.appendChild(s.host);
    const p = this.o.openPlayer(s.host, s.slot.media);
    s.player = p;
    sizeCanvas(s.host);
    this.resolveRemote(s.slot.remoteTracking, s.tracker);
    if (s.slot.verifications) this.o.log(`${s.slot.name}: ${s.slot.verifications} verification script(s), not run by this player`);
    p.on('playing', () => this.show(s));
    p.on('ready', ({ isLive }) => {
      if (s.vod !== null || s.player !== p) return;
      s.vod = !isLive;
      this.o.log(`${s.slot.name} is ${isLive ? 'live' : 'VOD'}, ` +
        `on air in ${((s.slot.startMs - this.breakTime(s.brk)) / 1000).toFixed(1)} s`);
      this.o.onEvent?.({ kind: 'loaded', name: s.slot.name, vod: !isLive });
      if (isLive) p.play();
    });
    p.on('error', ({ severity, message }) => {
      this.o.log(`${s.slot.name}: [${severity}] ${message}`);
      if (severity === 'fatal' && s.player === p) this.fail(s, 'failed');
    });
    p.load().catch((err: unknown) => {
      if (s.player !== p) return;
      this.o.log(`${s.slot.name}: ${(err as Error).message}`);
      this.fail(s, 'did not load');
    });
  }

  /** A VOD ad starts when the live frame on screen reaches its start: from
   *  the beginning, or for a viewer who arrived late, where it should be. */
  private startVod(s: AdSlot, t: number): void {
    const p = s.player!;
    const offset = t - s.slot.startMs;
    s.sought = true;
    if (offset >= s.slot.durationMs - 500) {
      this.close(s);
      return;
    }
    this.o.onEvent?.({ kind: 'fetch', name: s.slot.name, offsetMs: offset });
    p.play();
    p.seek(offset).catch((err: unknown) => this.o.log(`${s.slot.name}: seek: ${(err as Error).message}`));
  }

  /** The ad's first frame is here: it takes the screen. */
  private show(s: AdSlot): void {
    if (s.shown || s.done) return;
    s.shown = true;
    const prev = this.onAir;
    this.onAir = s;
    s.host!.classList.add('on');
    this.o.liveHost.classList.add('off');
    if (prev) {
      this.finish(prev);
      this.close(prev);
    }
    this.applySound();
    this.o.onEvent?.({ kind: 'screen', name: s.slot.name, vod: s.vod ?? false });
    const pos = this.position(s);
    if (!s.brk.started) {
      s.brk.started = true;
      s.brk.tracker.startAt(this.breakTime(s.brk));
    }
    s.brk.playedOut = false;
    if (!s.late) {
      // Only now is its media known to be here: 'ready' is just the catalog.
      s.tracker.action('loaded');
      s.tracker.startAt(pos);
    }
    this.o.log(`${s.slot.name} on screen, ${(pos / 1000).toFixed(1)} s into it, ` +
      `${Math.round(this.breakTime(s.brk) - s.slot.startMs - pos)} ms behind the live clock` +
      (s.late ? ': joined late, not measured' : ''));
  }

  /** The events of the end, if the ad got there. */
  private finish(s: AdSlot): void {
    const pos = this.position(s);
    s.brk.playedOut = pos >= s.slot.durationMs - END_TOLERANCE_MS;
    if (s.late) return;
    s.tracker.at(pos);
    if (s.brk.playedOut) s.tracker.ended();
  }

  /** The ad on screen is over: back to live, until the next one if any. */
  private leave(s: AdSlot): void {
    this.finish(s);
    this.close(s);
    this.applySound();
    this.o.onEvent?.({ kind: 'live', name: s.slot.name });
  }

  private fail(s: AdSlot, why: string): void {
    if (s.done) return;
    this.o.log(`${s.slot.name} ${why}, skipped`);
    if (!s.late) s.tracker.action('error');
    const wasOnAir = this.onAir === s;
    this.close(s);
    if (wasOnAir) {
      this.applySound();
      this.o.onEvent?.({ kind: 'live', name: s.slot.name });
    }
  }

  private endBreak(brk: Break): void {
    this.breaks.delete(brk.pod.m);
    this.finished.add(brk.pod.m);
    if (!brk.started) return;
    if (brk.playedOut) brk.tracker.ended();
    this.o.log(`${label(brk.pod.m)}: over, back to live`);
  }

  private close(s: AdSlot): void {
    s.done = true;
    if (this.onAir === s) {
      this.onAir = null;
      this.unpause(s.brk);
      this.o.liveHost.classList.remove('off');
    }
    const { player, host } = s;
    s.player = null;
    if (player) void player.destroy().finally(() => host?.remove());
    else host?.remove();
  }

  // ─── the viewer ──────────────────────────────────────────────────

  /** The ad on screen, or null on the live stream. */
  get ad(): AdState | null {
    const s = this.onAir;
    if (!s) return null;
    const { slot, brk } = s;
    return {
      name: slot.name, index: brk.slots.indexOf(s), count: brk.slots.length,
      paused: brk.pausedAt !== null, canPause: s.vod === true,
      skipInMs: slot.skipOffsetMs === undefined ? null : Math.max(0, slot.skipOffsetMs - this.position(s)),
      clickThrough: slot.clickThrough ?? null,
    };
  }

  /** The page's mute button: sound goes to whatever is on screen. */
  setSound(on: boolean): void {
    if (on !== this.soundOn) this.act(on ? 'unmute' : 'mute');
    this.soundOn = on;
    this.applySound();
  }

  /** Pause the ad, or go on with it: the rest of the break waits. */
  togglePause(): void {
    const s = this.onAir;
    if (!s?.vod || !s.player) return;
    const { brk } = s;
    if (brk.pausedAt === null) {
      brk.pausedAt = this.clock();
      s.player.pause();
      this.act('pause');
    } else {
      this.unpause(brk);
      s.player.play();
      this.act('resume');
    }
  }

  private unpause(brk: Break): void {
    if (brk.pausedAt === null) return;
    brk.delayMs += this.clock() - brk.pausedAt;
    brk.pausedAt = null;
  }

  /** Back to live until the next ad, once the ad's skipOffset has passed. */
  skip(): void {
    const s = this.onAir;
    if (!s || this.ad?.skipInMs !== 0) return;
    this.act('skip');
    this.close(s);
    this.applySound();
    this.o.log(`${s.slot.name} skipped`);
    this.o.onEvent?.({ kind: 'live', name: s.slot.name });
  }

  /** A click on the ad: the page to open, if it has one. */
  click(): string | null {
    const url = this.ad?.clickThrough ?? null;
    if (url !== null) this.act('clickTracking');
    return url;
  }

  setExpanded(on: boolean): void {
    this.act(on ? 'playerExpand' : 'playerCollapse');
  }

  private act(type: string): void {
    if (this.onAir && !this.onAir.late) this.onAir.tracker.action(type);
  }

  private applySound(): void {
    const ad = this.onAir?.player ?? null;
    for (const brk of this.breaks.values())
      for (const s of brk.slots) if (s.player && s.player !== ad) s.player.mute();
    if (ad) {
      this.o.live.mute();
      if (this.soundOn) void ad.unmute(); else ad.mute();
    } else if (this.soundOn) {
      void this.o.live.unmute();
    } else {
      this.o.live.mute();
    }
  }
}
