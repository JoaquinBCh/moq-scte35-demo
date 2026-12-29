// The distributor's tracking endpoint, as the draft describes it (section 7):
// the URLs in the records are capabilities, random and short-lived, and each
// player adds a pseudonym that this server gave it. A real one would now call
// the measurement vendors; this one tells the page what arrived.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** A capability outlives its break by this: a viewer can pause an ad. */
const KEEP_MS = 10 * 60_000;

/** @param {(beacon: object) => void} onBeacon called for each valid request */
export function beaconEndpoint(onBeacon) {
  const secret = randomBytes(32);
  /** capability -> { name, until, seen: event -> Set of client ids } */
  const capabilities = new Map();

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

  /** The capabilities of a break, from the sgai-server: { hex: ad name }. */
  function issue(names, breakEndMs) {
    const now = Date.now();
    for (const [cap, c] of capabilities) if (c.until < now) capabilities.delete(cap);
    for (const [cap, name] of Object.entries(names))
      capabilities.set(cap, { name, until: breakEndMs + KEEP_MS, seen: new Map() });
  }

  /** GET /c/CAPABILITY/EVENT?cid=PSEUDONYM&ts=MS. Returns the HTTP status. */
  function receive(url) {
    const u = new URL(url, 'http://localhost');
    const path = /^\/c\/([0-9a-f]{16})\/([A-Za-z]{1,32})$/.exec(u.pathname);
    if (!path) return 400;
    const [, cap, event] = path;
    const c = capabilities.get(cap);
    if (!c || c.until < Date.now()) return 404;
    const client = clientOf(u.searchParams.get('cid'));
    if (!client) return 403;
    if (!c.seen.has(event)) c.seen.set(event, new Set());
    const clients = c.seen.get(event);
    const again = clients.has(client);
    clients.add(client);
    const ts = Number(u.searchParams.get('ts'));
    onBeacon({
      path: u.pathname, event, name: c.name, client, again, clients: clients.size,
      at: Number.isFinite(ts) && ts > 0 ? ts : null, received: Date.now(),
    });
    return 204;
  }

  function middleware(req, res) {
    res.setHeader('cache-control', 'no-store');
    res.statusCode = req.method === 'GET' ? receive(req.url) : 405;
    res.end();
  }

  return { newClientId, issue, receive, middleware };
}
