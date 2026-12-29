/**
 * Server-guided ad insertion, the player's side.
 *
 * The SGAI broadcast carries, next to its video and audio, an event timeline
 * (eventType org.openmoq.insertion.v1) with one record per break:
 *
 *   [{"M": <splice, ms on the live clock>, "data": {"id": 7,
 *     "durationMs": 15000, "resume": "live", "assets": [
 *       {"namespace": "ads/ads/ad2", "startMs": <ms>, "durationMs": 10000},
 *       {"namespace": "ads/ads/ad3", "startMs": <ms>, "durationMs": 5000}]}}]
 *
 * An asset is a broadcast of its own; its catalog says which kind:
 *
 *  - VOD (isLive false): the ad sits whole in the relay's cache. The
 *    controller opens it a few seconds ahead, paused, and when the live
 *    frame on screen reaches startMs it plays it from the start (a seek, a
 *    FETCH from the relay), or from where the ad should be for a viewer
 *    who arrived late.
 *  - live: the ad origin starts it at startMs. The controller subscribes a
 *    few seconds ahead and shows its first frame: it left the origin at
 *    startMs, as the live frame at the splice point did, so both reach the
 *    screen with the same delay.
 *
 * Either way the ad is shown on its first frame, the live player keeps
 * playing underneath, hidden and silent, and comes back at the end of the
 * break at the live edge ("resume": "live").
 *
 * A player that does not know this eventType (the stock moq-playa) plays
 * the live stream and never sees the ads.
 */
import { Player } from '@openmoq/playa';

import { sizeCanvas } from './canvas.js';

export const INSERTION_EVENT_TYPE = 'org.openmoq.insertion.v1';

/** Open the ad's player this long before its start. */
const PRELOAD_MS = 3000;
/** Wait this long for the next ad before going back to live. */
const NEXT_AD_GRACE_MS = 1500;
/** Start a VOD ad this long before its splice (its seek is a FETCH from the
 *  relay cache: measured 20-76 ms early with 50). */
const SEEK_LEAD_MS = 0;
/** How often a VOD ad checks the live frame for its start. */
const ARM_POLL_MS = 10;

export interface Asset {
  readonly namespace: string;
  readonly startMs: number;
  readonly durationMs: number;
}

export interface Insertion {
  readonly id: number;
  readonly m: number;
  readonly durationMs: number;
  readonly resume: string;
  readonly assets: readonly Asset[];
}

interface TimelineEvent {
  readonly eventType: string;
  readonly records: readonly { readonly index: Record<string, unknown>; readonly data: unknown }[];
}

/** The engine under the playa facade emits the parsed timeline records. */
interface TimelineSource {
  on(event: 'event_timeline', cb: (e: TimelineEvent) => void): unknown;
}

export function parseInsertion(index: Record<string, unknown>, data: unknown): Insertion | null {
  const m = index['m'];
  if (typeof m !== 'number' || typeof data !== 'object' || data === null) return null;
  const d = data as Record<string, unknown>;
  if (typeof d['id'] !== 'number' || typeof d['durationMs'] !== 'number' || !Array.isArray(d['assets'])) return null;
  const assets: Asset[] = [];
  for (const a of d['assets'] as unknown[]) {
    const r = a as Record<string, unknown>;
    if (typeof r['namespace'] === 'string' && typeof r['startMs'] === 'number' && typeof r['durationMs'] === 'number')
      assets.push({ namespace: r['namespace'], startMs: r['startMs'], durationMs: r['durationMs'] });
  }
  return { id: d['id'], m, durationMs: d['durationMs'], resume: String(d['resume'] ?? 'live'), assets };
}

/** What the controller does, for a page that shows it (the flow page). */
export interface AdEvent {
  readonly kind: 'scheduled' | 'loaded' | 'fetch' | 'screen' | 'live';
  readonly brk: Insertion;
  readonly namespace?: string;
  readonly index?: number;
  readonly vod?: boolean;
  /** fetch: where in the ad it starts, in ms. */
  readonly offsetMs?: number;
}

export interface ControllerOptions {
  readonly live: Player;
  readonly liveHost: HTMLElement;
  readonly adHost: HTMLElement;
  /** Players for the ads, with the page's relay settings. */
  readonly openPlayer: (host: HTMLElement, namespace: string, autoplay: boolean) => Player;
  readonly log: (msg: string) => void;
  /** What is on screen, for the page: null is the live stream. */
  readonly onScreen: (state: { brk: Insertion; asset: number } | null) => void;
  readonly onEvent?: (e: AdEvent) => void;
}

interface AdSlot {
  readonly brk: Insertion;
  readonly index: number;
  readonly asset: Asset;
  readonly host: HTMLElement;
  player: Player | null;
  /** From the ad's catalog: null until it arrives. */
  vod: boolean | null;
  /** A VOD ad waiting for its start. */
  armTimer: number | null;
  shownAt: number | null;
  endTimer: number | null;
}

export class InsertionController {
  private readonly seen = new Set<number>();
  private readonly timers = new Set<number>();
  private slots: AdSlot[] = [];
  private onAir: AdSlot | null = null;
  private soundOn = false;

  constructor(private readonly o: ControllerOptions) {
    const engine = (o.live as unknown as { engine?: TimelineSource }).engine;
    if (!engine) {
      o.log('[sgai] this player does not expose its event timelines');
      return;
    }
    engine.on('event_timeline', (e) => {
      if (e.eventType !== INSERTION_EVENT_TYPE) return;
      for (const r of e.records) {
        const brk = parseInsertion(r.index, r.data);
        if (brk) this.schedule(brk);
      }
    });
  }

  /** The page's mute button: sound goes to whatever is on screen. */
  setSound(on: boolean): void {
    this.soundOn = on;
    this.applySound();
  }

  private schedule(brk: Insertion): void {
    const now = Date.now();
    if (this.seen.has(brk.id) || brk.m + brk.durationMs <= now) return;
    this.seen.add(brk.id);
    this.o.onEvent?.({ kind: 'scheduled', brk });
    this.o.log(`[sgai] break ${brk.id}: ${brk.assets.length} ad(s), ${brk.durationMs / 1000} s, ` +
      `starts in ${((brk.m - now) / 1000).toFixed(1)} s`);
    brk.assets.forEach((asset, index) => {
      if (asset.startMs + asset.durationMs <= now) return;
      const host = document.createElement('div');
      host.className = 'ad-layer';
      this.o.adHost.appendChild(host);
      const slot: AdSlot = {
        brk, index, asset, host, player: null, vod: null, armTimer: null, shownAt: null, endTimer: null,
      };
      this.slots.push(slot);
      this.later(() => this.preload(slot), asset.startMs - PRELOAD_MS - now);
    });
  }

  private later(fn: () => void, ms: number): number {
    const t = window.setTimeout(() => { this.timers.delete(t); fn(); }, Math.max(0, ms));
    this.timers.add(t);
    return t;
  }

  private preload(slot: AdSlot): void {
    const p = this.o.openPlayer(slot.host, slot.asset.namespace, false);
    slot.player = p;
    sizeCanvas(slot.host);
    p.on('playing', () => this.show(slot));
    p.on('ready', ({ isLive }) => {
      if (slot.vod !== null || slot.player !== p) return;
      slot.vod = !isLive;
      this.o.log(`[sgai] break ${slot.brk.id}: ${slot.asset.namespace} is ${isLive ? 'live' : 'VOD'}, ` +
        `on air in ${((slot.asset.startMs - Date.now()) / 1000).toFixed(1)} s`);
      this.o.onEvent?.({ kind: 'loaded', brk: slot.brk, namespace: slot.asset.namespace, index: slot.index, vod: !isLive });
      if (isLive) p.play();
      else slot.armTimer = window.setInterval(() => this.startVod(slot), ARM_POLL_MS);
    });
    p.on('error', ({ severity, message }) => this.o.log(`[sgai] ${slot.asset.namespace}: [${severity}] ${message}`));
    p.load().catch((err: unknown) => this.o.log(`[sgai] ${slot.asset.namespace}: ${(err as Error).message}`));
    // An ad that never shows (its origin is down) must not hold the slot.
    this.later(() => { if (slot.shownAt === null) this.drop(slot, 'no media'); },
      slot.asset.startMs + slot.asset.durationMs - Date.now());
  }

  /** A VOD ad starts when the live frame on screen reaches its start: from
   *  the beginning, or for a viewer who arrived late, where it should be. */
  private startVod(slot: AdSlot): void {
    const p = slot.player;
    if (!p || !p.seekable) return;
    const live = this.frameTimeMs(this.o.live) ?? Date.now();
    if (live < slot.asset.startMs - SEEK_LEAD_MS) return;
    this.disarm(slot);
    const offset = Math.max(0, live + SEEK_LEAD_MS - slot.asset.startMs);
    if (offset >= slot.asset.durationMs - 500) {
      this.drop(slot, 'over');
      return;
    }
    this.o.onEvent?.({ kind: 'fetch', brk: slot.brk, namespace: slot.asset.namespace, index: slot.index, offsetMs: offset });
    p.play();
    p.seek(offset).catch((err: unknown) => this.o.log(`[sgai] ${slot.asset.namespace}: seek: ${(err as Error).message}`));
  }

  private disarm(slot: AdSlot): void {
    if (slot.armTimer !== null) window.clearInterval(slot.armTimer);
    slot.armTimer = null;
  }

  /** The ad's first frame is here: it takes the screen. */
  private show(slot: AdSlot): void {
    if (slot.shownAt !== null || !this.slots.includes(slot)) return;
    slot.shownAt = Date.now();
    const prev = this.onAir;
    this.onAir = slot;
    slot.host.classList.add('on');
    this.o.liveHost.classList.add('off');
    if (prev) this.drop(prev, 'next ad');
    this.applySound();
    this.o.onScreen({ brk: slot.brk, asset: slot.index });
    this.o.onEvent?.({ kind: 'screen', brk: slot.brk, namespace: slot.asset.namespace, index: slot.index, vod: slot.vod ?? false });
    if (slot.vod) {
      this.showVod(slot);
      return;
    }
    // The ad's frames carry the wall clock they left the origin at, so the
    // frame on screen says how much of the slot is left. Without it, take
    // the first frame as the ad's start (a player that joined on time).
    const frameMs = this.frameTimeMs(slot.player);
    const at = frameMs ?? slot.asset.startMs;
    const delay = slot.shownAt - at;
    const liveMs = this.frameTimeMs(this.o.live);
    this.o.log(`[sgai] break ${slot.brk.id}: ${slot.asset.namespace} on screen, ` +
      `${((at - slot.asset.startMs) / 1000).toFixed(1)} s into it, ${delay} ms behind` +
      (frameMs === null ? ' (frame time unknown)' : '') +
      (liveMs === null ? '' : ` (live: ${slot.shownAt - liveMs} ms behind)`));
    slot.endTimer = this.later(() => this.finish(slot),
      slot.asset.startMs + slot.asset.durationMs + delay - Date.now());
  }

  /** A VOD ad's frames carry its media time: the frame on screen says how
   *  much of the ad is left. Logs how far it is from the live frame. */
  private showVod(slot: AdSlot): void {
    const us = slot.player?.videoPresentation?.frameTimestampUs;
    const media = us === null || us === undefined ? 0 : Number(us / 1000n);
    const live = this.frameTimeMs(this.o.live);
    this.o.log(`[sgai] break ${slot.brk.id}: ${slot.asset.namespace} on screen, ` +
      `${(media / 1000).toFixed(1)} s into it` +
      (live === null ? '' : `, ${live - slot.asset.startMs - media} ms behind the live clock`));
    slot.endTimer = this.later(() => this.finish(slot), slot.asset.durationMs - media);
  }

  /** Wall-clock time of the frame on screen, in ms, if the player knows it. */
  private frameTimeMs(p: Player | null): number | null {
    const us = p?.videoPresentation?.frameTimestampUs;
    if (us === null || us === undefined) return null;
    const ms = Number(us / 1000n);
    // A LOC timestamp here is the capture time: anything else is not ours.
    return Math.abs(ms - Date.now()) < 60_000 ? ms : null;
  }

  /** The ad's slot is over: the next ad, or back to live. */
  private finish(slot: AdSlot): void {
    if (this.onAir !== slot) return;
    const next = this.slots.find((s) => s.brk === slot.brk && s.index === slot.index + 1);
    if (next && next.shownAt === null) {
      // The next ad's first frame is on its way: hold this one's last frame.
      this.later(() => { if (this.onAir === slot) this.backToLive(slot); }, NEXT_AD_GRACE_MS);
      return;
    }
    if (!next) this.backToLive(slot);
  }

  private backToLive(slot: AdSlot): void {
    this.onAir = null;
    this.o.liveHost.classList.remove('off');
    this.drop(slot, 'break over');
    this.applySound();
    this.o.onScreen(null);
    this.o.onEvent?.({ kind: 'live', brk: slot.brk });
    this.o.log(`[sgai] break ${slot.brk.id}: back to live`);
  }

  private drop(slot: AdSlot, why: string): void {
    if (!this.slots.includes(slot)) return;
    this.slots = this.slots.filter((s) => s !== slot);
    if (slot.endTimer !== null) window.clearTimeout(slot.endTimer);
    this.disarm(slot);
    if (this.onAir === slot) {
      this.onAir = null;
      this.o.liveHost.classList.remove('off');
      this.o.onScreen(null);
    }
    if (why === 'no media') this.o.log(`[sgai] break ${slot.brk.id}: ${slot.asset.namespace} sent nothing, skipped`);
    const p = slot.player;
    slot.player = null;
    void p?.destroy().finally(() => slot.host.remove());
    if (!p) slot.host.remove();
  }

  private applySound(): void {
    const ad = this.onAir?.player ?? null;
    for (const s of this.slots) if (s.player && s.player !== ad) s.player.mute();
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
