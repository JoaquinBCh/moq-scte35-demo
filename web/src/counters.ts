/**
 * The counters: what the tracking endpoint (web/beacons.mjs) got for this
 * channel from all its viewers and from the ssai-server, per event, per break
 * and per ad, the vendor requests it held, and the players that refused a
 * record.
 */
interface Count { requests: number; viewers: number; server: number; held: number }
type Events = Readonly<Record<string, Count>>;
interface Stats {
  /** False on a server for strangers: no one zeroes the counts there. */
  resettable: boolean;
  events: Events;
  breaks: { m: number; rows: { index: number; name: string; events: Events }[] }[];
  recent: {
    received: number; index: number; name: string; event: string; who: string;
    held: number; example: string | null;
  }[];
  reports: {
    total: number; dropped: number; byCode: Record<string, number>;
    recent: { received: number; code: string; kid: string | null; m: string | null; client: string }[];
  };
}

const POD = ['podStart', 'podEnd'];
const TIMED = ['impression', 'start', 'firstQuartile', 'midpoint', 'thirdQuartile', 'complete'];
const TILES = ['podStart', ...TIMED, 'podEnd'];
const NONE: Count = { requests: 0, viewers: 0, server: 0, held: 0 };

const BREAKS_SHOWN = 5;
const POLL_MS = 1000;

const $ = (id: string): HTMLElement => document.getElementById(`cnt-${id}`)!;
const time = (ms: number): string => new Date(ms).toLocaleTimeString('en-GB', { hour12: false });

function el(tag: string, cls = '', text = ''): HTMLElement {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

function row(...cells: (string | HTMLElement)[]): HTMLElement {
  const tr = el('tr');
  tr.append(...cells.map((c) => (typeof c === 'string' ? el('td', '', c) : c)));
  return tr;
}

/** Viewers that sent it, and whether the server aired it. */
function cell(c: Count | undefined): HTMLElement {
  const td = el('td', c ? 'n on' : 'n', c ? String(c.viewers) : '·');
  if (c?.server) td.append(el('span', 'server', ' +server'));
  if (c) td.title = `${c.requests} requests from ${c.viewers} viewers; ${c.held} vendor requests held`;
  return td;
}

function others(events: Events): string {
  return Object.entries(events).filter(([e, c]) => c.requests > 0 && !TIMED.includes(e) && !POD.includes(e))
    .map(([e, c]) => `${e} ${c.requests}`).join(' · ');
}

function render(s: Stats): void {
  $('tiles').replaceChildren(...TILES.map((e) => {
    const c = s.events[e] ?? NONE, tile = el('div', 'tile');
    tile.append(el('div', 'name', e), el('div', 'hits', String(c.requests)),
      el('div', 'who', `${c.viewers} viewer${c.viewers === 1 ? '' : 's'} · server ${c.server}`),
      el('div', 'held', `${c.held} vendor requests held`));
    return tile;
  }));
  $('others').textContent = others(s.events) || 'none yet';

  $('ads-head').replaceChildren(...['break', 'ad', ...TIMED, 'other events'].map((h) => el('th', '', h)));
  $('ads').replaceChildren(...s.breaks.slice(0, BREAKS_SHOWN).flatMap((b) => b.rows.map((r) => {
    if (r.index >= 0) return row('', `${r.index + 1} · ${r.name}`, ...TIMED.map((e) => cell(r.events[e])), others(r.events));
    const both = document.createElement('td');
    both.colSpan = TIMED.length + 1;
    for (const e of POD) {
      const c = r.events[e];
      both.append(el('span', 'name', `${e} `), el('span', c ? 'n on' : 'n', String(c?.viewers ?? 0)),
        el('span', 'server', c?.server ? ' +server ' : ' '), '\u2003');
    }
    const pod = row(time(b.m), 'break', both);
    pod.className = 'pod';
    return pod;
  })));

  $('reports-total').textContent = s.reports.total
    ? `${s.reports.total} reports: ${Object.entries(s.reports.byCode).map(([c, n]) => `${c} ${n}`).join(', ')}` +
      (s.reports.dropped ? `; ${s.reports.dropped} more dropped` : '')
    : 'none: every player that got a record could verify it';
  $('reports').replaceChildren(...s.reports.recent.slice(0, 10).map((r) =>
    row(time(r.received), r.code, r.kid ?? '', r.m ?? '', r.client)));

  $('recent').replaceChildren(...s.recent.slice(0, 25).map((r) => {
    const tr = row(time(r.received), r.event, r.index < 0 ? 'break' : r.name, r.who, r.held ? String(r.held) : '');
    tr.append(el('td', 'url', r.example ?? ''));
    return tr;
  }));
}

/** Show the counts of @p channel, and keep them up to date. */
export function startCounters(channel: string): void {
  const panel = document.getElementById('counters') as HTMLDetailsElement;
  /** Only the latest question's answer is shown. */
  let asked = 0;

  async function poll(): Promise<void> {
    if (document.visibilityState === 'hidden' || !panel.open) return;
    const n = ++asked;
    try {
      const r = await fetch(`/api/stats?channel=${encodeURIComponent(channel)}`);
      const stats = (await r.json()) as Stats;
      if (n !== asked) return;
      render(stats);
      $('reset').hidden = !stats.resettable;
      $('status').textContent = '';
    } catch (err) {
      $('status').textContent = `no answer: ${(err as Error).message}`;
    }
  }

  $('reset').addEventListener('click', () => void fetch('/api/stats/reset', { method: 'POST' }).then(poll));
  void poll();
  window.setInterval(() => void poll(), POLL_MS);
}
