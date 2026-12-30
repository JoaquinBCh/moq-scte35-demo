// What the page asks its own server for: the relay settings and keys, the
// tracking endpoint and its counts, and the servers' state (JSON over UDP)
// relayed as Server-Sent Events. None of it goes through MOQ to the player.
// Vite's dev server (vite.config.mjs) and the public one (serve.mjs) use it.
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import dgram from 'node:dgram';
import { randomUUID } from 'node:crypto';
import { beaconEndpoint } from './beacons.mjs';

const here = dirname(fileURLToPath(import.meta.url));

const relayUrl = process.env.RELAY_WT_URL ?? 'https://localhost:4433/moq-relay';
const certHashFile = process.env.RELAY_CERT_SHA256
  ?? resolve(here, '../build/cert/cert.sha256');

const monitorPort = Number(process.env.MONITOR_PORT ?? 5040);
/** Pages that can follow the servers' state at once. */
const FOLLOWERS_MAX = 500;
/** A page this far behind (bytes) is not reading: let go of it. */
const BACKLOG_MAX = 1 << 20;

/** The channels whose records the page verifies, each with its own key. */
const channels = ['ads-live-ssaisei', 'ads-live-ssai', 'ads-live-sgai'];
const signDir = process.env.SIGN_DIR ?? resolve(here, '../build/keys');
/** Records name this host; no such host exists, so the page sends the
 *  requests here instead. A real endpoint gets them itself. */
const demoBeacons = 'https://beacons.example';
const beaconsOrigin = new URL(process.env.BEACONS_URL ?? demoBeacons).origin;

/** Read each time: a key can be replaced while the demo runs. */
function channelKeys(channel) {
  let keys = [];
  try {
    ({ keys } = JSON.parse(readFileSync(resolve(signDir, `${channel}.jwks.json`), 'utf8')));
  } catch { /* no key yet: every record is refused */ }
  return { keys, maxAgeSec: 600, clockSkewSec: 30 };
}

const allKeys = () => Object.fromEntries(channels.map((c) => [c.replaceAll('-', '/'), channelKeys(c)]));

/** What a player needs to act on the ad creative signaling records, given
 *  outside MOQ: the keys, its pseudonym and where tracking may go. */
function adSignaling(beacons) {
  return {
    keys: allKeys(),
    reports: '/api/beacons/sig',
    beacons: {
      clientId: beacons.newClientId(),
      authorities: { [beaconsOrigin]: beaconsOrigin === demoBeacons ? '/api/beacons' : null },
      jitterMs: 300,
    },
  };
}

function json(res, body) {
  res.setHeader('content-type', 'application/json');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(body));
}

function refuse(res, status) {
  res.statusCode = status;
  res.end();
}

/** @param {{ open?: boolean }} options open: strangers use this server, so
 *  no one can zero the counts and no viewer's browser shows in them.
 *  @returns handle(req, res), false if the request is not for the API */
export function demoApi({ open = false } = {}) {
  const clients = new Set();
  const recent = [];
  /** Another run does not know the pseudonyms of this one. */
  const run = randomUUID();
  const send = (text) => {
    for (const res of clients) {
      if (res.writableLength > BACKLOG_MAX) res.destroy();
      else res.write(text);
    }
  };
  const beacons = beaconEndpoint((beacon) => send(`event: beacon\ndata: ${JSON.stringify(beacon)}\n\n`));
  const onServer = (line, act) => {
    try { act(JSON.parse(line)); } catch (err) { console.error(`monitor: ${err.message}`); }
  };
  const monitor = dgram.createSocket('udp4');
  monitor.on('message', (msg) => {
    const line = msg.toString('utf8').replace(/\n/g, ' ');
    if (line.includes('"aired"')) {
      onServer(line, ({ data }) => beacons.aired(data.capability, data.event));
      return;
    }
    if (!line.includes('"tick"')) {
      recent.push(line);
      if (recent.length > 50) recent.shift();
    }
    if (line.includes('"capabilities"')) {
      onServer(line, ({ out, data }) => beacons.issue(
        data.capabilities, data.splice_ms + data.duration_ms, out.replaceAll('-', '/'), data.splice_ms));
    }
    send(`data: ${line}\n\n`);
  });
  monitor.on('error', (err) => console.error(`monitor udp ${monitorPort}: ${err.message}`));
  monitor.bind(monitorPort, '127.0.0.1');

  const routes = {
    '/api/monitor': (req, res) => {
      if (clients.size >= FOLLOWERS_MAX) {
        refuse(res, 503);
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      for (const line of recent) res.write(`data: ${line}\n\n`);
      clients.add(res);
      res.on('close', () => clients.delete(res));
    },
    '/api/beacons': (req, res) => {
      if (open) delete req.headers['user-agent'];
      beacons.middleware(req, res);
    },
    '/api/keys': (_req, res) => json(res, allKeys()),
    '/api/stats': (req, res) => {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/reset' && req.method === 'POST') {
        if (open) {
          refuse(res, 403);
          return;
        }
        beacons.reset();
      }
      json(res, {
        resettable: !open, ...beacons.stats(url.searchParams.get('channel')),
      });
    },
    '/api/config': (_req, res) => {
      let certHash = '';
      try { certHash = readFileSync(certHashFile, 'utf8').trim(); } catch { /* none */ }
      json(res, { run, relayUrl, certHash, adSignaling: adSignaling(beacons) });
    },
  };

  function handle(req, res) {
    const path = /^\/api\/[a-z]+(?=[/?]|$)/.exec(req.url)?.[0];
    if (!path || !Object.hasOwn(routes, path)) return false;
    req.url = req.url.slice(path.length).replace(/^(?!\/)/, '/');
    try {
      routes[path](req, res);
    } catch {
      refuse(res, 400);
    }
    return true;
  }

  return { handle, close: () => { try { monitor.close(); } catch { /* closed */ } } };
}
