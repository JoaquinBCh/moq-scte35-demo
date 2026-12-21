/**
 * A card that shows a broadcast's MSF catalog as it came on the catalog
 * track: one chip per track (what it is at a glance) and the raw JSON,
 * highlighted, with every track folded to one line until opened.
 *
 * The text comes from the player's own catalog_raw event, so the card shows
 * exactly the bytes the player read.
 */

/** Strings longer than this (init data, base64) are cut, and open on click. */
const LONG_STRING = 72;

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

export interface TrackSummary {
  readonly name: string;
  readonly kind: string;
  readonly detail: string;
}

function el(tag: string, cls?: string, text?: string): HTMLElement {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** What a catalog track is, in a few words. */
export function summarize(t: Record<string, Json>): TrackSummary {
  const s = (k: string): string => (typeof t[k] === 'string' ? (t[k] as string) : '');
  const n = (k: string): number | null => (typeof t[k] === 'number' ? (t[k] as number) : null);
  const packaging = s('packaging');
  const role = s('role');
  let kind = role || packaging;
  const bits: string[] = [];
  if (packaging === 'eventtimeline') {
    kind = 'event timeline';
    if (s('eventType')) bits.push(s('eventType'));
  } else if (packaging === 'mediatimeline') {
    kind = 'media timeline';
  } else {
    if (s('codec')) bits.push(s('codec'));
    const w = n('width'), h = n('height');
    if (w && h) bits.push(`${w}×${h}`);
    if (n('samplerate')) bits.push(`${(n('samplerate')! / 1000).toFixed(1)} kHz`);
    if (packaging) bits.push(packaging);
  }
  const depends = Array.isArray(t['depends']) ? (t['depends'] as Json[]).join(', ') : '';
  if (depends) bits.push(`→ ${depends}`);
  if (t['isLive'] === false) bits.push('VOD');
  if (n('trackDuration') !== null) bits.push(`${(n('trackDuration')! / 1000).toFixed(1)} s`);
  return { name: s('name'), kind, detail: bits.join(' · ') };
}

/** A chip's or a folded track's colour: the SCTE-35 track, timelines. */
function tone(s: TrackSummary): string {
  return s.name === 'scte35' ? 'is-signal' : /timeline/.test(s.kind) ? 'is-timeline' : '';
}

export class CatalogView {
  private readonly chips: HTMLElement;
  private readonly body: HTMLElement;
  private readonly meta: HTMLElement;
  private generations = 0;
  private names: string[] = [];
  private compareTo: CatalogView | null = null;
  private readonly dependents: CatalogView[] = [];

  /** What a repeated update is called in the header ("objects", "records"). */
  countLabel = 'objects';

  constructor(host: HTMLElement, title: string, namespace: string, private readonly note = '') {
    host.classList.add('catalog-card');
    const head = el('div', 'cat-head');
    head.append(el('span', 'cat-title', title), el('code', 'cat-ns', namespace));
    this.meta = el('span', 'cat-meta', 'waiting for the catalog…');
    head.append(this.meta);
    this.chips = el('div', 'cat-chips');
    this.body = el('pre', 'cat-json');
    host.append(head, this.chips, this.body);
    if (note) host.append(el('p', 'cat-note', note));
  }

  /** Mark this card's tracks against another catalog: added and removed. */
  diffAgainst(other: CatalogView): void {
    this.compareTo = other;
    other.dependents.push(this);
  }

  /** Say what the card is waiting for, before anything arrives. */
  waiting(text: string): void {
    if (!this.generations) this.meta.textContent = text;
  }

  /** A catalog object's payload, as received. */
  update(text: string | null): void {
    if (!text) return;
    let doc: Json;
    try {
      doc = JSON.parse(text) as Json;
    } catch {
      return;
    }
    if (typeof doc !== 'object' || doc === null) return;
    this.generations++;
    const tracks = !Array.isArray(doc) && Array.isArray(doc['tracks']) ? (doc['tracks'] as Json[]) : null;
    // A delta update (MSF) has no track list: keep the chips of the last full one.
    if (tracks) this.names = tracks.map((t) => summarize(t as Record<string, Json>).name);
    this.meta.textContent = `${new TextEncoder().encode(text).length} bytes` +
      (this.generations > 1 ? ` · ${this.generations} ${this.countLabel}` : '');
    if (tracks) this.renderChips(tracks);
    this.body.replaceChildren(this.render(doc, 0, null));
    for (const d of this.dependents) d.refreshDiff();
  }

  private refreshDiff(): void {
    this.chips.querySelectorAll('.chip.removed').forEach((c) => c.remove());
    this.chips.querySelectorAll('.chip.added').forEach((c) => c.classList.remove('added'));
    this.markDiff();
  }

  private renderChips(tracks: Json[]): void {
    this.chips.replaceChildren();
    for (const t of tracks) {
      const s = summarize(t as Record<string, Json>);
      const chip = el('div', `chip ${tone(s)}`);
      chip.dataset['name'] = s.name;
      chip.append(el('b', '', s.name), el('span', 'kind', s.kind));
      if (s.detail) chip.append(el('span', 'detail', s.detail));
      this.chips.append(chip);
    }
    this.markDiff();
  }

  private markDiff(): void {
    const base = this.compareTo?.names;
    if (!base?.length || !this.names.length) return;
    for (const chip of this.chips.querySelectorAll<HTMLElement>('.chip')) {
      if (!base.includes(chip.dataset['name'] ?? '')) chip.classList.add('added');
    }
    for (const name of base) {
      if (this.names.includes(name)) continue;
      const gone = el('div', 'chip removed');
      gone.append(el('b', '', name), el('span', 'kind', 'removed'));
      this.chips.append(gone);
    }
  }

  // ─── JSON ────────────────────────────────────────────────────────

  private render(v: Json, depth: number, key: string | null): Node {
    if (v === null) return el('span', 'j-null', 'null');
    if (typeof v === 'boolean') return el('span', 'j-bool', String(v));
    if (typeof v === 'number') return el('span', 'j-num', String(v));
    if (typeof v === 'string') return this.renderString(v);
    if (Array.isArray(v)) return this.renderArray(v, depth, key);
    return this.renderObject(v, depth, key === 'tracks' || key === 'publishTracks');
  }

  private renderString(s: string): Node {
    const quoted = JSON.stringify(s);
    if (quoted.length <= LONG_STRING) return el('span', 'j-str', quoted);
    const span = el('span', 'j-str long', `${quoted.slice(0, LONG_STRING - 24)}…" `);
    const size = el('span', 'j-size', `${s.length} chars`);
    span.append(size);
    span.title = 'click to show it whole';
    span.addEventListener('click', () => { span.replaceChildren(quoted); span.classList.remove('long'); }, { once: true });
    return span;
  }

  private renderArray(a: Json[], depth: number, key: string | null): Node {
    if (a.length === 0) return document.createTextNode('[]');
    if (a.every((x) => x === null || typeof x !== 'object')) {
      const f = document.createDocumentFragment();
      f.append('[');
      a.forEach((x, i) => { if (i) f.append(', '); f.append(this.render(x, depth + 1, null)); });
      f.append(']');
      return f;
    }
    const f = document.createDocumentFragment();
    f.append('[\n');
    a.forEach((x, i) => {
      f.append(this.indent(depth + 1), this.render(x, depth + 1, key), i < a.length - 1 ? ',\n' : '\n');
    });
    f.append(this.indent(depth), ']');
    return f;
  }

  /** An object; a catalog track folds to one line until opened. */
  private renderObject(o: { [k: string]: Json }, depth: number, isTrack: boolean): Node {
    const keys = Object.keys(o);
    if (keys.length === 0) return document.createTextNode('{}');
    const inner = document.createDocumentFragment();
    keys.forEach((k, i) => {
      inner.append(this.indent(depth + 1), el('span', 'j-key', JSON.stringify(k)), ': ',
        this.render(o[k]!, depth + 1, k), i < keys.length - 1 ? ',\n' : '\n');
    });
    if (!isTrack) {
      const f = document.createDocumentFragment();
      f.append('{\n', inner, this.indent(depth), '}');
      return f;
    }
    const s = summarize(o as Record<string, Json>);
    const track = el('span', `j-track ${tone(s)}`);
    const closed = el('span', 'when-closed');
    closed.append(el('span', 'j-arrow', '▸ '), '{ ', el('span', 'j-key', '"name"'), ': ',
      el('span', 'j-str', JSON.stringify(s.name)), ', … }', el('span', 'j-fold', `  ${keys.length} fields · ${s.kind}`));
    const opened = el('span', 'when-open');
    const head = el('span', 'j-head');
    head.append(el('span', 'j-arrow', '▾ '), '{');
    opened.append(head, '\n', inner, this.indent(depth), '}');
    closed.addEventListener('click', () => track.classList.add('open'));
    head.addEventListener('click', () => track.classList.remove('open'));
    track.append(closed, opened);
    return track;
  }

  private indent(depth: number): string {
    return '  '.repeat(depth);
  }
}
