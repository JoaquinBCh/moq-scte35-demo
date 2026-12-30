// The distributor's tracking endpoint, as the draft describes it (section 7):
// the URLs in the records are capabilities, random and short-lived, and each
// player adds a pseudonym that this server gave it. One request here stands
// for all those of the ad's vendors (vendors.mjs), once per viewer and event.
// It also counts everything, for the page's counters, and takes the reports of
// the players that refused a record.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { vendorUrls } from './vendors.mjs';

/** A capability outlives its break by this: a viewer can pause an ad. */
const KEEP_MS = 10 * 60_000;
const BREAKS_KEPT = 20;
const RECENT_KEPT = 50;
/** Failure reports taken from one viewer. */
const REPORTS_PER_CLIENT = 50;
/** What a player can report (web/src/failure-report.ts). */
const REPORT_CODES = new Set([
  'SigMissing', 'SigMalformed', 'AlgNotPermitted', 'UnknownKid', 'WrongChannel', 'BadSignature', 'NoIat', 'Stale',
  'NoCrypto', 'BadRecord', 'KeysUnavailable', 'TrackAbsent',
]);

const newCount = () => ({ requests: 0, server: 0, held: 0, clients: new Set() });
/** The count of @p event in @p map, made if it is the first. */
const countOf = (map, event) => {
  if (!map.has(event)) map.set(event, newCount());
  return map.get(event);
};
const asJson = (map) => Object.fromEntries([...map].map(([event, c]) => [event, {
  requests: c.requests, viewers: c.clients.size, server: c.server, held: c.held,
}]));

function keepLast(list, item, max) {
  list.unshift(item);
  if (list.length > max) list.pop();
}

/** @param {(beacon: object) => void} onBeacon called for each valid request */
export function beaconEndpoint(onBeacon) {
  const secret = randomBytes(32);
  /** capability -> { row, brk, until } */
  const capabilities = new Map();
  /** Newest first: { channel, m, rows: [{ index, name, events }] } */
  let breaks = [];
  /** channel -> event -> count */
  let totals = new Map();
  let recent = [];
  let reports = { total: 0, dropped: 0, byCode: {}, recent: [], perClient: new Map() };

  const sign = (id) => createHmac('sha256', secret).update(id).digest('base64url');

  /** A pseudonym for one page load, signed so that it cannot be made up. */
  function newClientId() {
    const id = randomBytes(9).toString('base64url');
    return `${id}.${sign(id)}`;
  }

  function clientOf(cid) {
    const [id, mac] = (cid ?? '').split('.');
    if (!id || !mac) return null;
    const given = Buffer.from(mac), good = Buffer.from(sign(id));
    return given.length === good.length && timingSafeEqual(given, good) ? id : null;
  }

  /** The capabilities of a break, from the server: { hex: ad name }, the
   *  pod's first and then its ads' in order. */
  function issue(names, breakEndMs, channel = '', m = 0) {
    const now = Date.now();
    for (const [cap, c] of capabilities) if (c.until < now) capabilities.delete(cap);
    const brk = { channel, m, rows: [] };
    Object.entries(names).forEach(([cap, name], i) => {
      const row = { index: i - 1, name, events: new Map() };
      brk.rows.push(row);
      capabilities.set(cap, { row, brk, until: breakEndMs + KEEP_MS });
    });
    keepLast(breaks, brk, BREAKS_KEPT);
  }

  function live(cap) {
    const c = capabilities.get(cap);
    return c && c.until >= Date.now() ? c : null;
  }

  function counts(c, event) {
    const { channel } = c.brk;
    if (!totals.has(channel)) totals.set(channel, new Map());
    return [countOf(c.row.events, event), countOf(totals.get(channel), event)];
  }

  const note = (c, event, who, held) => keepLast(recent, {
    received: Date.now(), channel: c.brk.channel, m: c.brk.m, index: c.row.index, name: c.row.name, event, who,
    held: held.length, example: held[0] ?? null,
  }, RECENT_KEPT);

  /** GET /c/CAPABILITY/EVENT?cid=PSEUDONYM&ts=MS. Returns the HTTP status. */
  function receive(url, userAgent) {
    const u = new URL(url, 'http://localhost');
    if (u.pathname === '/sig') return report(u.searchParams);
    const path = /^\/c\/([0-9a-f]{16})\/([A-Za-z]{1,32})$/.exec(u.pathname);
    if (!path) return 400;
    const [, cap, event] = path;
    const c = live(cap);
    if (!c) return 404;
    const client = clientOf(u.searchParams.get('cid'));
    if (!client) return 403;
    const ts = Number(u.searchParams.get('ts'));
    const at = Number.isSafeInteger(ts) && ts > 0 && ts < 8.64e15 ? ts : null;
    const [row, total] = counts(c, event);
    const again = row.clients.has(client);
    // The vendors hear of each viewer once per event, however often it asks.
    const held = again ? [] : vendorUrls(event, { name: c.row.name, index: c.row.index, at: at ?? Date.now(), userAgent });
    for (const n of [row, total]) {
      n.requests++;
      n.held += held.length;
      n.clients.add(client);
    }
    note(c, event, client, held);
    onBeacon({
      path: u.pathname, event, name: c.row.name, client, again, clients: row.clients.size, at, received: Date.now(),
    });
    return 204;
  }

  /** The ssai-server put @p event on air. It is counted apart, and no vendor
   *  hears of it: the viewers' own requests are what gets measured. */
  function aired(cap, event) {
    const c = live(cap);
    if (!c) return;
    for (const n of counts(c, event)) n.server++;
    note(c, event, 'server', []);
  }

  /** GET /sig?channel=&code=&kid=&m=&cid=: a player that refused a record, or
   *  found none, says so. Nobody else would know: its requests never come. */
  function report(q) {
    const client = clientOf(q.get('cid'));
    if (!client) return 403;
    const sent = reports.perClient.get(client) ?? 0;
    if (sent >= REPORTS_PER_CLIENT) {
      reports.dropped++;
      return 429;
    }
    reports.perClient.set(client, sent + 1);
    const given = q.get('code') ?? '';
    const code = REPORT_CODES.has(given) ? given : 'Other';
    reports.total++;
    reports.byCode[code] = (reports.byCode[code] ?? 0) + 1;
    const short = (key) => q.get(key)?.slice(0, 64) ?? null;
    keepLast(reports.recent, {
      received: Date.now(), channel: short('channel'), code, kid: short('kid'), m: short('m'), client,
    }, RECENT_KEPT);
    return 204;
  }

  /** Everything counted, of one channel or of all. */
  function stats(channel) {
    const of = (x) => !channel || x.channel === channel;
    const sum = new Map();
    for (const [name, events] of totals) {
      if (channel && name !== channel) continue;
      for (const [event, c] of events) {
        const s = countOf(sum, event);
        s.requests += c.requests;
        s.server += c.server;
        s.held += c.held;
        for (const id of c.clients) s.clients.add(id);
      }
    }
    const { perClient: _, recent: lastReports, ...failures } = reports;
    return {
      events: asJson(sum),
      breaks: breaks.filter(of).map((b) => ({ ...b, rows: b.rows.map((r) => ({ ...r, events: asJson(r.events) })) })),
      recent: recent.filter(of),
      reports: { ...failures, recent: lastReports.filter(of) },
    };
  }

  /** Counts from zero; the capabilities stay good. */
  function reset() {
    for (const b of breaks) for (const r of b.rows) r.events.clear();
    totals = new Map();
    recent = [];
    reports = { total: 0, dropped: 0, byCode: {}, recent: [], perClient: new Map() };
  }

  function middleware(req, res) {
    res.setHeader('cache-control', 'no-store');
    res.statusCode = req.method === 'GET' ? receive(req.url, req.headers['user-agent']) : 405;
    res.end();
  }

  return { newClientId, issue, receive, aired, stats, reset, middleware };
}
