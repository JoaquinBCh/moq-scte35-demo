/**
 * Server-side ad insertion, the player's side: it reports the ads and does
 * nothing else.
 *
 * The ads come in the video and audio of the broadcast. The ad creative
 * signaling track next to them says when each one is on, on the clock of that
 * video, and what to request as it plays. This follows the frame on screen
 * and makes those requests. A record that does not verify is not acted on:
 * the ads still show, and nobody reports them.
 *
 * A player without this plays the same stream, and measures nothing.
 */
import type { Player } from '@openmoq/playa';

import type { Pod, Slot, TrackingEvent } from './ad-signal.js';
import { breakLabel, type FeedOptions, frameTimeMs, type NextEvent, RecordFeed, sooner } from './record-feed.js';
import type { AdState } from './sgai.js';
import { type BeaconSender, EventTracker, resolveRemote } from './tracking.js';

/** How often it looks at the frame on screen. */
const TICK_MS = 10;
/** An ad first seen this long after its start is not measured: the viewer
 *  joined in the middle of it. The ones after it are. */
const LATE_JOIN_MS = 1000;
/** The picture jumped this much: what is in between was not shown. */
const JUMP_MS = 1000;

export interface StitchedOptions extends Pick<FeedOptions, 'keys' | 'refreshKeys' | 'onRefused'> {
  readonly player: Player;
  readonly beacons: BeaconSender;
  readonly log: (msg: string) => void;
  /** A record that verified: a new break, or a correction of one. */
  readonly onBreak?: (pod: Pod, kid: string) => void;
  /** A tracking event happened: its requests are on their way. */
  readonly onTracking?: (event: TrackingEvent) => void;
}

interface Break {
  pod: Pod;
  readonly tracker: EventTracker;
  slots: StitchedSlot[];
  started: boolean;
}

interface StitchedSlot {
  slot: Slot;
  readonly tracker: EventTracker;
  started: boolean;
  /** Joined late: it is on screen, and it is not measured. */
  late: boolean;
  done: boolean;
}

export class StitchedAds {
  private readonly finished = new Set<number>();
  private readonly breaks = new Map<number, Break>();
  private readonly feed: RecordFeed;
  private ticker: number | null = null;
  /** The frame on screen at the last tick. */
  private lastMs: number | null = null;
  private onAir: { readonly brk: Break; readonly s: StitchedSlot } | null = null;
  private soundOn = false;
  private player: Player;

  constructor(private readonly o: StitchedOptions) {
    this.player = o.player;
    this.feed = new RecordFeed(o.player, {
      ...o,
      onPod: (pod, kid) => this.schedule(pod, kid),
      onObject: (held) => this.withdraw(held),
    });
    this.watchErrors();
  }

  /** Another player takes the place of one whose picture stopped. An ad that
   *  was on goes on, less what was not shown. */
  replaceLive(player: Player): void {
    this.player = player;
    this.feed.follow(player);
    this.watchErrors();
    if (this.soundOn) void player.unmute();
  }

  private watchErrors(): void {
    const { player } = this;
    player.on('error', ({ severity }) => { if (severity === 'fatal' && this.player === player) this.act('error'); });
  }

  /** Resolves when every record received so far has been dealt with. */
  settled(): Promise<void> {
    return this.feed.settled();
  }

  private schedule(pod: Pod, kid: string): void {
    const now = frameTimeMs(this.player) ?? Date.now();
    const known = this.breaks.get(pod.m);
    if (known) {
      this.correct(known, pod);
      this.o.log(`${breakLabel(pod.m)}: corrected record`);
    } else {
      if (this.finished.has(pod.m) || pod.m + pod.durationMs <= now) return;
      const tracker = new EventTracker(pod.tracking, pod.durationMs, this.fire);
      this.breaks.set(pod.m, { pod, tracker, started: false, slots: pod.slots.map((s) => this.newSlot(s)) });
      resolveRemote(pod.remoteTracking, tracker, this.o.beacons, this.o.log);
      this.o.log(`${breakLabel(pod.m)}: ${pod.slots.length} ad(s) in the stream, ${pod.durationMs / 1000} s, ` +
        `on screen in ${((pod.m - now) / 1000).toFixed(1)} s`);
      this.ticker ??= window.setInterval(() => this.tick(), TICK_MS);
    }
    this.o.onBreak?.(pod, kid);
  }

  /** The latest record of a break is the good one, except for what already
   *  happened: no event fires twice. */
  private correct(brk: Break, pod: Pod): void {
    brk.pod = pod;
    brk.tracker.replace(pod.tracking, pod.durationMs);
    brk.slots = pod.slots.map((slot) => {
      const same = brk.slots.find((s) => s.slot.key === slot.key);
      if (!same) return this.newSlot(slot);
      same.slot = slot;
      same.tracker.replace(slot.tracking, slot.durationMs);
      return same;
    });
    if (this.onAir?.brk === brk && !brk.slots.includes(this.onAir.s)) this.onAir = null;
  }

  /** Every object holds all the records in force. One that is gone before its
   *  break starts was cancelled. */
  private withdraw(held: ReadonlySet<number>): void {
    for (const [m, brk] of this.breaks) {
      if (brk.started || held.has(m)) continue;
      this.breaks.delete(m);
      this.o.log(`${breakLabel(m)}: cancelled`);
    }
  }

  private newSlot(slot: Slot): StitchedSlot {
    const tracker = new EventTracker(slot.tracking, slot.durationMs, this.fire);
    resolveRemote(slot.remoteTracking, tracker, this.o.beacons, this.o.log);
    return { slot, tracker, started: false, late: false, done: false };
  }

  private readonly fire = (event: TrackingEvent): void => {
    this.o.beacons.send(event);
    this.o.onTracking?.(event);
  };

  // ─── the break ───────────────────────────────────────────────────

  private tick(): void {
    const now = frameTimeMs(this.player);
    // Before the first frame nothing is on screen, whatever the clock says.
    if (now !== null) {
      const jumped = this.lastMs !== null && Math.abs(now - this.lastMs) > JUMP_MS;
      this.lastMs = now;
      for (const [m, brk] of this.breaks) if (now >= m) this.play(brk, now - m, jumped);
    }
    if (this.breaks.size === 0 && this.ticker !== null) {
      window.clearInterval(this.ticker);
      this.ticker = null;
      this.lastMs = null;
    }
  }

  /** The frame on screen is @p t ms into the break. */
  private play(brk: Break, t: number, jumped: boolean): void {
    const over = t >= brk.pod.durationMs;
    if (!brk.started && !over) {
      brk.started = true;
      brk.tracker.startAt(t);
    } else if (jumped) {
      brk.tracker.startAt(t);
    }
    if (brk.started) {
      for (const s of brk.slots) this.playSlot(brk, s, t - s.slot.startMs, jumped);
      brk.tracker.at(t);
    }
    if (!over) return;
    if (brk.started && !jumped) brk.tracker.ended();
    if (this.onAir?.brk === brk) this.onAir = null;
    this.breaks.delete(brk.pod.m);
    this.finished.add(brk.pod.m);
    if (brk.started) this.o.log(`${breakLabel(brk.pod.m)}: over, back to live`);
  }

  private playSlot(brk: Break, s: StitchedSlot, pos: number, jumped: boolean): void {
    if (s.done || pos < 0) return;
    const over = pos >= s.slot.durationMs;
    if (over) {
      s.done = true;
      if (this.onAir?.s === s) this.onAir = null;
      // Every frame up to here was shown, so the end was too.
      if (s.started && !s.late && !jumped) s.tracker.ended();
      return;
    }
    if (!s.started) {
      s.started = true;
      s.late = pos > LATE_JOIN_MS;
      this.onAir = { brk, s };
      this.o.log(`${s.slot.name} on screen, ${(pos / 1000).toFixed(1)} s into it` +
        (s.late ? ': joined late, not measured' : ''));
      if (s.late) return;
      s.tracker.action('loaded');
      s.tracker.startAt(pos);
    } else if (!s.late) {
      if (jumped) s.tracker.startAt(pos);
      s.tracker.at(pos);
    }
  }

  // ─── the viewer ──────────────────────────────────────────────────

  /** The ad on screen, or null on the live stream. */
  get ad(): AdState | null {
    if (!this.onAir) return null;
    const { brk, s } = this.onAir;
    return {
      name: s.slot.name, index: brk.slots.indexOf(s), count: brk.slots.length,
      paused: false, canPause: false, skipInMs: null, clickThrough: s.slot.clickThrough ?? null,
    };
  }

  /** What is on screen: here, always the stream. */
  get screen(): Player {
    return this.player;
  }

  /** The next event to report, if the ads play on. */
  next(): NextEvent | null {
    const now = frameTimeMs(this.player);
    let first: NextEvent | null = null;
    if (now === null) return null;
    for (const [m, brk] of this.breaks) {
      first = sooner(first, brk.tracker.next(now - m));
      for (const s of brk.slots)
        if (!s.late && !s.done) first = sooner(first, s.tracker.next(now - m - s.slot.startMs));
    }
    return first;
  }

  setSound(on: boolean): void {
    if (on !== this.soundOn) this.act(on ? 'unmute' : 'mute');
    this.soundOn = on;
    if (on) void this.player.unmute(); else this.player.mute();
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
    if (this.onAir && !this.onAir.s.late) this.onAir.s.tracker.action(type);
  }
}
