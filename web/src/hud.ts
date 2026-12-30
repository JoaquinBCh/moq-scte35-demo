/**
 * What the player is doing, over the picture: whether the video moves and how
 * long after the server it shows, the event due next, the signature, and what became of the
 * last minute's tracking requests.
 */
import type { Player } from '@openmoq/playa';

import { frameTimeMs, type NextEvent, type Refusal } from './record-feed.js';
import type { Outcome } from './tracking.js';

const WINDOW_MS = 60_000;
/** The picture has not changed for this long: it is not a slow frame. */
const FROZEN_MS = 1500;
const COLORS: Readonly<Record<Outcome['result'], string>> = {
  sent: '#3fb950', failed: '#ff7b72', blocked: '#f0883e', observed: '#8b949e',
};

export interface HudOptions {
  readonly live: () => Player;
  /** The player on screen, which in SGAI can be an ad's. */
  readonly screen: () => Player;
  readonly next: () => NextEvent | null;
  readonly reports: () => number;
  /** How far ahead of the wall clock the stream's is as it leaves the
   *  server, or null: its timestamps alone do not give the delay. */
  readonly serverLeadMs: () => number | null;
}

export class Hud {
  private readonly text = document.createElement('pre');
  private readonly strip = document.createElement('canvas');
  private outcomes: Outcome[] = [];
  private signature = 'no record yet';
  private frame: { readonly player: Player; readonly us: bigint; readonly since: number } | null = null;

  constructor(private readonly host: HTMLElement, private readonly o: HudOptions) {
    this.strip.width = 280;
    this.strip.height = 18;
    host.append(this.text, this.strip);
    window.setInterval(() => { if (!host.hidden) this.render(); }, 250);
  }

  toggle(): boolean {
    this.host.hidden = !this.host.hidden;
    if (!this.host.hidden) this.render();
    return !this.host.hidden;
  }

  verified(kid: string): void {
    this.signature = `ok (${kid})`;
  }

  refused({ reason }: Refusal): void {
    this.signature = `REFUSED: ${reason}, requests held`;
  }

  outcome(o: Outcome): void {
    this.outcomes.push(o);
  }

  private video(now: number): string {
    const player = this.o.screen();
    const us = player.videoPresentation?.frameTimestampUs;
    if (us === null || us === undefined) return 'no frame yet';
    if (this.frame?.us !== us || this.frame.player !== player) this.frame = { player, us, since: now };
    const still = now - this.frame.since;
    const at = frameTimeMs(this.o.live()), lead = this.o.serverLeadMs();
    const behind = at === null || lead === null ? '' : ` · live ${Math.round(now + lead - at)} ms after the server`;
    return (still < FROZEN_MS ? '● moving' : `▲ STILL for ${(still / 1000).toFixed(1)} s`) + behind;
  }

  private render(): void {
    const now = Date.now();
    this.outcomes = this.outcomes.filter((o) => now - o.at < WINDOW_MS);
    const count = (r: Outcome['result']): number => this.outcomes.filter((o) => o.result === r).length;
    const next = this.o.next(), last = this.outcomes.at(-1), reports = this.o.reports();
    const others = (['failed', 'blocked', 'observed'] as const)
      .filter((r) => count(r) > 0).map((r) => ` · ${count(r)} ${r}`).join('');
    this.text.textContent = [
      `video      ${this.video(now)}`,
      `next       ${next ? `${next.type} in ${(next.inMs / 1000).toFixed(1)} s` : 'no break announced'}`,
      `signature  ${this.signature}${reports ? ` · ${reports} reported` : ''}`,
      `last 60 s  ${count('sent')} sent${others}`,
      `last one   ${last ? `${last.type}: ${last.result}${last.result === 'sent' ? `, ${last.delayMs} ms after it` : ''}` : '–'}`,
    ].join('\n');
    const ctx = this.strip.getContext('2d')!, { width, height } = this.strip;
    ctx.clearRect(0, 0, width, height);
    for (const o of this.outcomes) {
      ctx.fillStyle = COLORS[o.result];
      ctx.fillRect(width * (1 - (now - o.at) / WINDOW_MS) - 1, 2, 2, height - 4);
    }
  }
}
