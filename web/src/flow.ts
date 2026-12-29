/**
 * The demo page (/?v=sei|track|sgai): the
 * chain origin -> relay -> server -> relay -> player, the input and the
 * output side by side, the catalogs both players read, and a timeline of
 * cues and ads. For SGAI, also the ads: the ad server that leaves them in
 * the relay's cache and the player that fetches each one at the splice.
 *
 * The server state comes from its monitor (UDP datagrams relayed by the
 * dev server as Server-Sent Events on /api/monitor), outside MOQ: nothing of
 * it reaches the viewer's player. The players here are the plain
 * @openmoq/playa player; on SGAI the output one runs the insertion
 * controller (sgai.ts).
 */
import { Player } from '@openmoq/playa';

import { AD_SIGNAL_EVENT_TYPE, type AdMedia } from './ad-signal.js';
import { sizeCanvas } from './canvas.js';
import { CatalogView } from './catalog-view.js';
import { FLOWS, flowById } from './flows.js';
import type { KeyProvision } from './record-sig.js';
import { base64ToBytes, decodeSpliceInfo, describe } from './scte35.js';
import { type AdEvent, InsertionController } from './sgai.js';
import { type BeaconProvision, BeaconSender } from './tracking.js';
import { type Beacon, TrackingView } from './tracking-view.js';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const params = new URLSearchParams(location.search);
const flow = flowById(params.get('v'));
const sgai = flow.mode === 'sgai';
const WINDOW_MS = 90_000;
/** The ads of the SGAI flow, as the ad server publishes them. */
const AD_PREFIX = 'ads/ads';

/** /api/config: what the page is given outside MOQ. */
interface Config {
  readonly relayUrl: string;
  readonly certHash: string;
  readonly adSignaling: { readonly keys: KeyProvision; readonly beacons: BeaconProvision };
}

/** The engine under the playa facade: its raw catalog and timeline events. */
interface Engine {
  on(event: 'catalog_raw', cb: (e: { text: string | null }) => void): unknown;
  on(event: 'event_timeline', cb: (e: {
    eventType: string;
    records: readonly { index: Record<string, unknown>; data: unknown; wire?: unknown }[];
  }) => void): unknown;
}
const engineOf = (p: Player): Engine | null => (p as unknown as { engine?: Engine }).engine ?? null;

/** "ads-live-track" and "ads/live/track" name the same namespace. */
const sameNs = (a: string, b: string): boolean => a.replace(/-/g, '/') === b.replace(/-/g, '/');

interface MonitorMsg {
  in: string; out: string; at_ms: number; now_ms: number;
  data: {
    state: string; source?: string; kind?: string; splice_ms?: number; live_ms?: number;
    scte35?: string; event_id?: number; duration_ms?: number; ad?: string; slot?: number;
    break_end_ms?: number; ads_ms?: number; mode?: string; video_in?: number;
    video_live?: number; video_ad?: number; cues?: number; breaks?: number;
  };
}

// ─── chrome ────────────────────────────────────────────────────────

function renderChrome(): void {
  const nav = $('flows');
  for (const f of FLOWS) {
    const a = document.createElement('a');
    a.href = `?v=${f.id}`;
    a.textContent = f.tab;
    if (f === flow) a.className = 'active';
    nav.appendChild(a);
  }
  $('how').textContent = flow.how;
  $('origin-ns').textContent = flow.input;
  $('origin-role').textContent = flow.origin;
  $('out-ns').textContent = flow.output;
  $('in-tag').textContent = flow.input;
  $('out-tag').textContent = flow.output;
  $('signal-label').textContent = `Signal (${flow.carriage})`;
  const tracks = flow.inputTracks
    .map((t) => (/scte35|SEI/.test(t) ? `<span class="s">${t}</span>` : t)).join('<br>');
  $('l1-tracks').innerHTML = tracks;
  $('l2-tracks').innerHTML = tracks;
  if (!sgai) return;
  document.title = 'MOQ SGAI · flow';
  $('page-title').textContent = 'SGAI over MOQ';
  $('server-title').textContent = 'sgai-server';
  const out = 'video<br>audio<br><span class="s">ad-creative</span>';
  $('l3-tracks').innerHTML = out;
  $('l4-tracks').innerHTML = out;
  $('player-role').textContent = 'plays the live stream and reads its ad creative signaling: ' +
    'for each break it gets the ads from the relay, and reports what it played';
  $('ads-row').hidden = false;
  $('out-note').textContent = 'What the viewer sees: the live stream, and for each break the ads ' +
    'this player fetched from the relay\'s cache.';
  $('out-label').textContent = 'player (this page)';
  $('console-title').textContent = 'sgai-server log (outside MOQ) and this page\'s player';
}

// ─── console ───────────────────────────────────────────────────────

function consoleLine(kind: string, what: string, detail: string, at = Date.now()): void {
  const li = document.createElement('li');
  li.innerHTML = '<span class="t"></span><span class="k"></span><span class="d"></span>';
  const [t, k, d] = li.querySelectorAll('span');
  t!.textContent = new Date(at).toLocaleTimeString('en-GB', { hour12: false });
  k!.textContent = kind.toUpperCase();
  k!.className = `k ${kind}`;
  d!.textContent = detail ? `${what} · ${detail}` : what;
  $('console').prepend(li);
  while ($('console').children.length > 200) $('console').lastElementChild!.remove();
}

// ─── diagram ───────────────────────────────────────────────────────

const AD_COLORS: Record<string, string> = { ad1: 'var(--ad1)', ad2: 'var(--ad2)', ad3: 'var(--ad3)' };
const adColor = (name?: string): string => AD_COLORS[name ?? ''] ?? 'var(--ad1)';

function pulse(linkId: string, delayMs: number): void {
  window.setTimeout(() => {
    const wire = $(linkId).querySelector('.wire')!;
    const dot = document.createElement('div');
    dot.className = 'pulse';
    wire.appendChild(dot);
    window.setTimeout(() => dot.remove(), 600);
  }, delayMs);
}

function flash(nodeId: string, delayMs: number): void {
  window.setTimeout(() => {
    $(nodeId).classList.add('flash');
    window.setTimeout(() => $(nodeId).classList.remove('flash'), 900);
  }, delayMs);
}

let mode = 'live';
let modeAd = '';
let breakEndMs = 0;
let spliceMs = 0;

function setMode(next: string, ad?: string): void {
  mode = next;
  modeAd = ad ?? '';
  const node = $('n-ssai'), badge = $('mode');
  const color = adColor(ad);
  for (const el of [node, $('l3'), $('l4'), $('n-player')]) el.style.setProperty('--adcolor', color);
  node.classList.toggle('ad', next === 'ad');
  $('l3').classList.toggle('ad', next === 'ad');
  $('l4').classList.toggle('ad', next === 'ad');
  badge.className = `mode ${next}`;
  badge.textContent = next === 'ad' ? `AD · ${ad}` : next === 'scheduled' ? 'BREAK SCHEDULED' : 'LIVE';
}

function renderSsaiBig(): void {
  const now = Date.now();
  if (sgai) {
    // The media passes untouched: the server's part is the announced break.
    const next = now < spliceMs ? 'scheduled' : now < breakEndMs ? 'onair' : 'live';
    const badge = $('mode');
    badge.className = `mode ${next === 'scheduled' ? 'scheduled' : 'live'}`;
    badge.textContent = next === 'scheduled' ? 'BREAK ANNOUNCED' : next === 'onair' ? 'BREAK ON AIR' : 'LIVE';
    $('ssai-big').textContent =
      next === 'scheduled' ? `splice in ${((spliceMs - now) / 1000).toFixed(1)} s`
        : next === 'onair' ? `${Math.ceil((breakEndMs - now) / 1000)} s of break left`
          : 'live passes through';
    return;
  }
  $('ssai-big').textContent =
    mode === 'ad' ? `${Math.max(0, Math.ceil((breakEndMs - now) / 1000))} s of break left`
      : mode === 'scheduled' ? `splice in ${Math.max(0, (spliceMs - now) / 1000).toFixed(1)} s`
        : 'live passes through';
}

// ─── timeline ──────────────────────────────────────────────────────

interface Mark { at: number; kind: 'arrive' | 'splice' | 'in' }
interface Seg { name: string; start: number; end?: number }
interface Lead { from: number; to: number }
const marks: Mark[] = [];
const segs: Seg[] = [];
const leads: Lead[] = [];

function x(at: number, now: number): number {
  return 100 * (1 - (now - at) / WINDOW_MS);
}

function renderTimeline(): void {
  const now = Date.now();
  const cues = $('lane-cues'), out = $('lane-out');
  for (const lane of [cues, out]) lane.querySelectorAll('.mark, .seg, .lead').forEach((e) => e.remove());
  for (const l of leads) {
    if (l.to < now - WINDOW_MS) continue;
    const el = document.createElement('div');
    el.className = 'lead';
    el.style.left = `${Math.max(0, x(l.from, now))}%`;
    el.style.width = `${Math.max(0, x(Math.min(l.to, now), now) - Math.max(0, x(l.from, now)))}%`;
    cues.appendChild(el);
  }
  for (const m of marks) {
    if (m.at < now - WINDOW_MS || m.at > now) continue;
    const el = document.createElement('div');
    el.className = `mark ${m.kind}`;
    el.style.left = `${x(m.at, now)}%`;
    cues.appendChild(el);
  }
  const live = document.createElement('div');
  live.className = 'seg';
  live.style.cssText = 'left:0;width:100%;background:var(--live)';
  out.appendChild(live);
  for (const s of segs) {
    const end = s.end ?? now;
    if (end < now - WINDOW_MS) continue;
    const el = document.createElement('div');
    el.className = 'seg';
    const left = Math.max(0, x(s.start, now));
    el.style.left = `${left}%`;
    el.style.width = `${Math.max(0, x(end, now) - left)}%`;
    el.style.background = adColor(s.name);
    el.textContent = s.name;
    out.appendChild(el);
  }
}

// ─── monitor ───────────────────────────────────────────────────────

function onMonitor(msg: MonitorMsg): void {
  // Flows 2 and 3 read the same input: the output tells their servers apart.
  if (!sameNs(msg.in, flow.input) || !sameNs(msg.out, flow.output)) return;
  const d = msg.data;
  switch (d.state) {
    case 'tick':
      // The sgai-server never serves ads: its state is the announced break.
      if (sgai) {
        $('ssai-counters').textContent = `video: ${d.video_in} frames in, all republished · ${d.cues} cues · ` +
          `${d.breaks} ${d.breaks === 1 ? 'break' : 'breaks'} announced`;
        return;
      }
      if (d.mode && (d.mode !== mode || (d.mode === 'ad' && d.ad !== modeAd))) setMode(d.mode, d.ad);
      $('ssai-counters').textContent =
        `video: ${d.video_in} frames in · ${d.video_live} live · ${d.video_ad} ad` +
        ` · ${d.cues} cues · ${d.breaks} breaks`;
      return;
    case 'cue': {
      let what = `cue via ${d.source}`;
      try {
        what += ` · ${describe(decodeSpliceInfo(base64ToBytes(d.scte35 ?? '')))}`;
      } catch { /* show it undecoded */ }
      const lead = (d.splice_ms ?? msg.now_ms) - msg.now_ms;
      consoleLine('cue', what, lead > 50 ? `splice in ${(lead / 1000).toFixed(1)} s` : 'splice now', msg.now_ms);
      if (!onTrack && d.scte35) showSignal(JSON.stringify({ splice_info_section: d.scte35 }), d.scte35);
      flash('n-origin', 0); pulse('l1', 0); flash('n-relay1', 450); pulse('l2', 500); flash('n-ssai', 950);
      if (d.kind === 'out') {
        marks.push({ at: msg.now_ms, kind: 'arrive' }, { at: d.splice_ms ?? msg.now_ms, kind: 'splice' });
        if (lead > 50) leads.push({ from: msg.now_ms, to: d.splice_ms ?? msg.now_ms });
      } else if (d.kind === 'in') {
        marks.push({ at: d.splice_ms ?? msg.now_ms, kind: 'in' });
      }
      return;
    }
    case 'scheduled':
      spliceMs = d.splice_ms ?? msg.at_ms;
      breakEndMs = spliceMs + (d.duration_ms ?? 0);
      if (sgai) {
        consoleLine('cue', `break ${d.event_id} announced on the ad-creative track`,
          `splice in ${((spliceMs - msg.now_ms) / 1000).toFixed(1)} s, ${(d.duration_ms ?? 0) / 1000} s`, msg.now_ms);
        pulse('l3', 0); flash('n-relay2', 450); pulse('l4', 500); flash('n-player', 950);
        return;
      }
      if (mode !== 'ad') setMode('scheduled');
      consoleLine('cue', `break ${d.event_id} scheduled`, `${(d.duration_ms ?? 0) / 1000} s`, msg.now_ms);
      return;
    case 'ad': {
      const open = segs.at(-1);
      if (open && open.end === undefined) open.end = msg.at_ms;
      segs.push({ name: d.ad ?? '?', start: msg.at_ms });
      breakEndMs = d.break_end_ms ?? breakEndMs;
      setMode('ad', d.ad);
      consoleLine('ad', `${d.ad} starts`, `break ${d.event_id}, slot ${d.slot}: the ssai-server serves the ad's groups`, msg.now_ms);
      return;
    }
    case 'live': {
      const open = segs.at(-1);
      if (open && open.end === undefined) open.end = msg.at_ms;
      setMode('live');
      consoleLine('live', 'back to live', `after ${(d.ads_ms ?? 0) / 1000} s of ads, on a live keyframe`, msg.now_ms);
      return;
    }
    case 'cancelled':
      setMode('live');
      consoleLine('live', `break ${d.event_id} cancelled`, '', msg.now_ms);
      return;
  }
}

// ─── players ───────────────────────────────────────────────────────

function hexToBuffer(hex: string): ArrayBuffer {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out.buffer;
}

// ─── catalogs ──────────────────────────────────────────────────────

const catIn = new CatalogView($('cat-in'), 'Input', flow.input,
  sgai || flow.id === 'track'
    ? 'What the origin publishes: the SCTE-35 signal travels as a track of its own.'
    : 'What the origin publishes: the SCTE-35 signal rides inside the media, so the catalog does not show it.');
const catOut = new CatalogView($('cat-out'), 'Output', flow.output, sgai
  ? 'What the viewer\'s player reads: the live tracks, untouched, plus the ad-creative event timeline that depends on the video.'
  : 'What the viewer\'s player reads: plain video and audio, no SCTE-35. The ads come in the same tracks.');
catOut.diffAgainst(catIn);

function watchCatalog(p: Player, view: CatalogView): void {
  engineOf(p)?.on('catalog_raw', (e) => view.update(e.text));
}

// ─── the SCTE-35 signal: what the origin sends ─────────────────────

const SCTE35_EVENT_TYPE = 'urn:scte:scte35:2022:bin';
const onTrack = flow.inputTracks.includes('scte35');

/** One card with the last cue as it travels, and a line with what it says. */
function signalCard(): (json: string, b64: string | undefined) => void {
  const host = $('cat-scte35');
  const server = sgai ? 'sgai-server' : 'ssai-server';
  const card = onTrack
    ? new CatalogView(host, 'scte35 track', `${flow.input} · scte35`,
      'The last object on the scte35 track (MSF event timeline, eventType ' + SCTE35_EVENT_TYPE +
      '): the splice point on the live clock (M) and the splice_info_section, base64. The ' + server +
      ' reads it; the viewer\'s player never does.')
    : new CatalogView(host, 'SCTE-35 in the SEI', `${flow.input} · video`,
      'The splice_info_section the ssai-server found in the SEI of the frame where the break ' +
      'starts, base64. It rides inside the H.264 frame, so neither catalog shows it.');
  card.countLabel = onTrack ? 'objects' : 'cues';
  card.waiting('waiting for the next cue…');
  const decoded = document.createElement('p');
  decoded.className = 'cat-decoded';
  host.insertBefore(decoded, host.querySelector('.cat-note'));
  return (json, b64) => {
    card.update(json);
    host.classList.add('fresh');
    window.setTimeout(() => host.classList.remove('fresh'), 900);
    try {
      decoded.textContent = b64 ? `→ ${describe(decodeSpliceInfo(base64ToBytes(b64)))}` : '';
    } catch {
      decoded.textContent = '';
    }
  };
}
const showSignal = signalCard();

/** On a scte35 track, the objects exactly as the input player receives them. */
function watchScte35Track(input: Player): void {
  engineOf(input)?.on('event_timeline', (e) => {
    if (e.eventType !== SCTE35_EVENT_TYPE) return;
    for (const r of e.records) {
      const data = r.data as { scte35_payload?: string } | null;
      showSignal(JSON.stringify([r.wire]), data?.scte35_payload);
    }
  });
}

// ─── SGAI: the ads ─────────────────────────────────────────────────

function sgaiCards(): { ad: CatalogView; record: CatalogView } {
  $('cat-ad').hidden = false;
  $('cat-record').hidden = false;
  const ad = new CatalogView($('cat-ad'), 'Ad', `${AD_PREFIX}/adN`,
    'An ad, from the ad server: VOD (isLive false, trackDuration), with a media timeline per track. ' +
    'The player needs that timeline to seek, and a seek is a FETCH.');
  const record = new CatalogView($('cat-record'), 'Ad creative signaling record', `${flow.output} · ad-creative`,
    'The last record on the ad-creative track (draft-riedl-moq-ad-creative-signaling): when the break starts on ' +
    'the live clock (M, ms), its ads with their slots (seconds), where each one is (media), what to request as it ' +
    'plays (tracking), and the signature (sig). Every object of the track repeats the records in force.');
  record.countLabel = 'objects';
  ad.waiting('opening ad1 for its catalog…');
  record.waiting('waiting for the next break…');
  return { ad, record };
}

function closeSegment(): void {
  const open = segs.at(-1);
  if (open && open.end === undefined) open.end = Date.now();
}

function onAdEvent(e: AdEvent): void {
  const { name } = e;
  for (const id of ['l-fetch', 'n-adplayer', 'n-player', 'n-cache']) $(id).style.setProperty('--adcolor', adColor(name));
  switch (e.kind) {
    case 'loaded':
      $('adplayer-state').textContent = `${name} opened, paused · ${e.vod ? 'VOD' : 'live'}`;
      flash('n-adplayer', 0);
      return;
    case 'fetch': {
      const from = ((e.offsetMs ?? 0) / 1000).toFixed(1);
      $('adplayer-state').textContent = `seek(${from} s) → FETCH ${name}`;
      $('fetch-label').innerHTML = '<b></b><br>';
      $('fetch-label').querySelector('b')!.textContent = `FETCH ${name}`;
      $('fetch-label').append(`from ${from} s`);
      $('cache-state').textContent = `serving ${name} from the cache`;
      $('l-fetch').classList.add('on');
      flash('n-cache', 0); pulse('l-fetch', 0); flash('n-adplayer', 450);
      return;
    }
    case 'screen':
      $('adplayer-state').textContent = `${name} on screen`;
      $('n-adplayer').classList.add('ad');
      $('n-player').classList.add('ad');
      closeSegment();
      segs.push({ name, start: Date.now() });
      return;
    case 'live':
      $('adplayer-state').textContent = 'idle';
      $('cache-state').textContent = 'holding ad1 · ad2 · ad3';
      $('fetch-label').innerHTML = 'FETCH adN<br>from the splice';
      $('l-fetch').classList.remove('on');
      for (const id of ['n-adplayer', 'n-player']) $(id).classList.remove('ad');
      closeSegment();
      return;
  }
}

/** The controls over an ad. What the viewer does here is tracked too. */
function adControls(controller: InsertionController): void {
  const stage = $('out-stage'), pause = $('ad-pause'), skip = $<HTMLButtonElement>('ad-skip'), expand = $('ad-expand');
  const render = (): void => {
    const { ad } = controller;
    $('ad-badge').hidden = $('ad-controls').hidden = $('ad-click').hidden = ad === null;
    if (!ad) return;
    $('ad-badge').textContent = `AD ${ad.index + 1} of ${ad.count}`;
    $('ad-click').hidden = ad.clickThrough === null;
    pause.hidden = !ad.canPause;
    pause.textContent = ad.paused ? 'resume' : 'pause';
    skip.hidden = ad.skipInMs === null;
    skip.disabled = ad.skipInMs !== 0;
    skip.textContent = ad.skipInMs ? `skip in ${Math.ceil(ad.skipInMs / 1000)}` : 'skip';
  };
  window.setInterval(render, 100);
  pause.addEventListener('click', () => { controller.togglePause(); render(); });
  skip.addEventListener('click', () => { controller.skip(); render(); });
  $('ad-click').addEventListener('click', () => {
    const url = controller.click();
    if (url !== null) window.open(url, '_blank', 'noopener');
  });
  expand.addEventListener('click', () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else stage.requestFullscreen().catch((err: unknown) => consoleLine('error', (err as Error).message, ''));
  });
  document.addEventListener('fullscreenchange', () => {
    const on = document.fullscreenElement === stage;
    expand.textContent = on ? 'collapse' : 'expand';
    controller.setExpanded(on);
  });
}

function startSgai(
  output: Player, cfg: Config, open: (host: HTMLElement, media: AdMedia, autoplay: boolean) => Player,
): { controller: InsertionController; tracking: TrackingView } {
  const cards = sgaiCards();
  $('tracking').hidden = false;
  const tracking = new TrackingView($('trk'), cfg.adSignaling.beacons.clientId.split('.')[0]!);
  // The ad's catalog before the first break: open ad1 paused, read it, close it.
  const probeHost = document.createElement('div');
  probeHost.hidden = true;
  document.body.append(probeHost);
  const probe = open(probeHost, { relayUrl: cfg.relayUrl, namespace: `${AD_PREFIX}/ad1` }, false);
  let probed = false;
  engineOf(probe)?.on('catalog_raw', (e) => {
    cards.ad.update(e.text);
    if (probed) return;
    probed = true;
    window.setTimeout(() => void probe.destroy().finally(() => probeHost.remove()), 500);
  });
  probe.load().catch(() => cards.ad.waiting('the ad server is not up'));

  engineOf(output)?.on('event_timeline', (e) => {
    if (e.eventType !== AD_SIGNAL_EVENT_TYPE) return;
    const last = e.records.at(-1);
    if (last) cards.record.update(JSON.stringify([last.wire]));
  });
  const log = (msg: string): void => consoleLine(
    /back to live|skipped/.test(msg) ? 'live' : /on screen/.test(msg) ? 'ad' : /refused/.test(msg) ? 'error' : 'player', msg, '');
  const controller = new InsertionController({
    live: output,
    liveHost: $('p-out'),
    adHost: $('p-ads'),
    keys: cfg.adSignaling.keys,
    beacons: new BeaconSender(cfg.adSignaling.beacons, log),
    openPlayer: (host, media) => {
      const p = open(host, media, false);
      watchCatalog(p, cards.ad);
      return p;
    },
    log,
    onBreak: (pod, kid) => {
      tracking.addBreak(pod, kid);
      $('adplayer-state').textContent = `next: ${pod.slots.map((s) => s.name).join(', ')}`;
    },
    onRefused: (reason) => tracking.refused(reason),
    onTracking: (event) => tracking.requested(event),
    onEvent: onAdEvent,
  });
  adControls(controller);
  return { controller, tracking };
}

/** One sound button per player; sound plays from one of them at a time. */
function soundButtons(setIn: (on: boolean) => void, setOut: (on: boolean) => void): void {
  const buttons = { in: $('in-snd'), out: $('out-snd') };
  let on: 'in' | 'out' | null = null;
  const pick = (k: 'in' | 'out'): void => {
    on = on === k ? null : k;
    setIn(on === 'in');
    setOut(on === 'out');
    for (const [key, b] of Object.entries(buttons)) {
      b.setAttribute('aria-pressed', String(on === key));
      b.textContent = on === key ? 'sound on' : 'sound off';
    }
  };
  buttons.in.addEventListener('click', () => pick('in'));
  buttons.out.addEventListener('click', () => pick('out'));
}

async function main(): Promise<void> {
  renderChrome();
  setMode('live');
  const cfg = (await (await fetch('/api/config')).json()) as Config;
  const open = (host: HTMLElement, media: AdMedia, autoplay = true): Player => new Player(host, {
    url: media.relayUrl,
    // The hash is of our relay's certificate: an ad can be on another one.
    ...(cfg.certHash && media.relayUrl === cfg.relayUrl ? { certHash: hexToBuffer(cfg.certHash) } : {}),
    namespace: media.namespace,
    autoplay,
    muted: true,
  });
  const input = open($('p-in'), { relayUrl: cfg.relayUrl, namespace: flow.input });
  const output = open($('p-out'), { relayUrl: cfg.relayUrl, namespace: flow.output });
  sizeCanvas($('p-in'));
  sizeCanvas($('p-out'));
  watchCatalog(input, catIn);
  watchCatalog(output, catOut);
  if (onTrack) watchScte35Track(input);
  input.on('statechange', ({ state }) => { $('in-state').textContent = state; });
  output.on('statechange', ({ state }) => { $('out-state').textContent = state; });
  const setSound = (p: Player) => (on: boolean): void => { if (on) void p.unmute(); else p.mute(); };
  const ads = sgai ? startSgai(output, cfg, open) : null;
  soundButtons(setSound(input),
    ads ? (on) => ads.controller.setSound(on) : setSound(output));

  const es = new EventSource('/api/monitor');
  es.onmessage = (ev) => {
    try { onMonitor(JSON.parse(ev.data as string) as MonitorMsg); } catch { /* skip */ }
  };
  es.addEventListener('beacon', (ev) => ads?.tracking.arrived(JSON.parse(ev.data as string) as Beacon));
  window.setInterval(() => { renderTimeline(); renderSsaiBig(); }, 200);

  await Promise.all([input.load(), output.load()]);
}

main().catch((err: unknown) => consoleLine('error', (err as Error).message, ''));
