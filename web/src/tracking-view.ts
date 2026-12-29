/**
 * The tracking panel: a row per ad (and one per break) with every event its
 * record asks for, from planned to requested by this player to received by
 * the tracking endpoint.
 */
import type { Pod, TrackingEvent } from './ad-signal.js';
import type { Refusal } from './record-feed.js';

/** What the endpoint got (web/beacons.mjs), from any viewer. */
export interface Beacon {
  readonly path: string;
  readonly event: string;
  readonly name: string;
  readonly client: string;
  /** This client had already sent it. */
  readonly again: boolean;
  /** Viewers that sent it so far. */
  readonly clients: number;
  /** When it happened, as the player says, and when it got here. */
  readonly at: number | null;
  readonly received: number;
}

const BREAKS_SHOWN = 3;
/** Shown apart: they only happen if the viewer or the player does something. */
const ON_ACTION = new Set([
  'mute', 'unmute', 'pause', 'resume', 'skip', 'playerExpand', 'playerCollapse', 'clickTracking', 'error',
]);

function el(tag: string, cls = '', text = ''): HTMLElement {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

const time = (ms: number): string => new Date(ms).toLocaleTimeString('en-GB', { hour12: false });
const pathOf = (url: string): string => new URL(url).pathname;

export class TrackingView {
  private readonly breaks = new Map<number, HTMLElement>();
  private readonly chips = new Map<string, HTMLElement>();
  private readonly rows: HTMLElement;
  private readonly signature: HTMLElement;
  private readonly totals: HTMLElement;
  private sent = 0;
  private received = 0;

  /** @p clientId is this page's pseudonym, without its signature. */
  constructor(host: HTMLElement, private readonly clientId: string) {
    const head = el('div', 'trk-head');
    this.signature = el('span', 'trk-sig', 'no record yet');
    this.totals = el('span', 'trk-totals');
    head.append(this.signature, el('code', '', `viewer ${clientId}`), this.totals);
    this.rows = el('div', 'trk-rows');
    host.append(head, this.rows);
    this.count();
  }

  addBreak(pod: Pod, kid: string): void {
    this.signature.textContent = `signature ok · ${kid}`;
    this.signature.className = 'trk-sig ok';
    const box = el('div', 'trk-break');
    box.append(this.row(`break ${time(pod.m)}`, `${pod.durationMs / 1000} s`, pod.tracking));
    for (const s of pod.slots) box.append(this.row(s.name, `${s.durationMs / 1000} s`, s.tracking));
    const old = this.breaks.get(pod.m);
    if (old) old.replaceWith(box);
    else this.rows.prepend(box);
    this.breaks.set(pod.m, box);
    while (this.rows.children.length > BREAKS_SHOWN) this.rows.lastElementChild!.remove();
    for (const [m, b] of this.breaks) if (!b.isConnected) this.breaks.delete(m);
    for (const [path, chip] of this.chips) if (!chip.isConnected) this.chips.delete(path);
  }

  refused({ code, reason }: Refusal): void {
    this.signature.textContent = code === 'TrackAbsent' ? reason : `record refused: ${reason}`;
    this.signature.className = 'trk-sig bad';
  }

  requested(event: TrackingEvent): void {
    for (const url of event.urls) {
      this.sent++;
      const chip = this.chips.get(pathOf(url));
      if (!chip) continue;
      chip.classList.remove('received');
      chip.classList.add('sent');
      chip.title = `requested ${time(Date.now())}`;
    }
    this.count();
  }

  arrived(b: Beacon): void {
    const chip = this.chips.get(b.path);
    if (chip && b.clients > 1) chip.dataset['viewers'] = `${b.clients} viewers`;
    if (b.client !== this.clientId) return;
    this.received++;
    this.count();
    if (!chip) return;
    chip.classList.remove('sent');
    chip.classList.add('received');
    const late = b.at === null ? '' : `, ${b.received - b.at} ms after the event`;
    chip.title = `received ${time(b.received)}${late}`;
  }

  private count(): void {
    this.totals.textContent = `${this.sent} requested · ${this.received} received`;
  }

  private row(name: string, length: string, events: readonly TrackingEvent[]): HTMLElement {
    const row = el('div', 'trk-row');
    const label = el('div', 'trk-label');
    label.append(el('b', '', name), el('span', '', length));
    const timed = el('div', 'trk-chips'), action = el('div', 'trk-chips on-action');
    for (const e of events) {
      const at = e.offsetMs === undefined ? '' : ` ${e.offsetMs / 1000} s`;
      for (const url of e.urls) {
        const known = this.chips.get(pathOf(url));
        const chip = known ?? el('span', 'trk-chip', `${e.type}${at}`);
        this.chips.set(pathOf(url), chip);
        (ON_ACTION.has(e.type) ? action : timed).append(chip);
      }
    }
    const chips = el('div');
    chips.append(timed);
    if (action.children.length) chips.append(action);
    row.append(label, chips);
    return row;
  }
}
