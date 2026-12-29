// Vite config for the demo page. It imports nothing from 'vite', so it runs
// with the Vite of deps/moq-playa/examples (scripts/web.sh).
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import dgram from 'node:dgram';
import { beaconEndpoint } from './beacons.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const playa = process.env.PLAYA_DIR ?? resolve(here, '../deps/moq-playa');
const pkg = (name, file = 'index.ts') => resolve(playa, 'packages', name, 'src', file);

const relayUrl = process.env.RELAY_WT_URL ?? 'https://localhost:4433/moq-relay';
const certHashFile = process.env.RELAY_CERT_SHA256
  ?? resolve(here, '../build/cert/cert.sha256');

const monitorPort = Number(process.env.MONITOR_PORT ?? 5040);

/** The channel whose records the page verifies, and its key set. */
const channel = 'ads-live-sgai';
const signDir = process.env.SIGN_DIR ?? resolve(here, '../build/keys');
/** Records name this host; no such host exists, so the page sends the
 *  requests here instead. A real endpoint gets them itself. */
const demoBeacons = 'https://beacons.example';
const beaconsOrigin = new URL(process.env.BEACONS_URL ?? demoBeacons).origin;

/** What a player needs to act on the ad creative signaling records, given
 *  outside MOQ: the keys, its pseudonym and where tracking may go. */
function adSignaling(beacons) {
  let keys = [], kid;
  try {
    ({ keys } = JSON.parse(readFileSync(resolve(signDir, `${channel}.jwks.json`), 'utf8')));
    kid = readFileSync(resolve(signDir, `${channel}.kid`), 'utf8').trim();
  } catch { /* no key yet: every record is refused */ }
  return {
    keys: { keys, kid, maxAgeSec: 600, clockSkewSec: 30 },
    beacons: {
      clientId: beacons.newClientId(),
      authorities: { [beaconsOrigin]: beaconsOrigin === demoBeacons ? '/api/beacons' : null },
      jitterMs: 300,
    },
  };
}

/** Dev-server API: the relay settings, the tracking endpoint, and the
 *  servers' state (JSON over UDP) relayed to the page as Server-Sent Events.
 *  None of it goes through MOQ to the player. */
function demoApi() {
  const clients = new Set();
  const recent = [];
  const beacons = beaconEndpoint((beacon) => {
    for (const res of clients) res.write(`event: beacon\ndata: ${JSON.stringify(beacon)}\n\n`);
  });
  const monitor = dgram.createSocket('udp4');
  monitor.on('message', (msg) => {
    const line = msg.toString('utf8').replace(/\n/g, ' ');
    if (!line.includes('"tick"')) {
      recent.push(line);
      if (recent.length > 50) recent.shift();
    }
    if (line.includes('"capabilities"')) {
      try {
        const { data } = JSON.parse(line);
        beacons.issue(data.capabilities, data.splice_ms + data.duration_ms);
      } catch (err) {
        console.error(`monitor: ${err.message}`);
      }
    }
    for (const res of clients) res.write(`data: ${line}\n\n`);
  });
  monitor.on('error', (err) => console.error(`monitor udp ${monitorPort}: ${err.message}`));
  monitor.bind(monitorPort, '127.0.0.1');
  return {
    name: 'scte35-demo-api',
    configureServer(server) {
      server.httpServer?.on('close', () => { try { monitor.close(); } catch { /* closed */ } });
      server.middlewares.use('/api/monitor', (req, res) => {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        for (const line of recent) res.write(`data: ${line}\n\n`);
        clients.add(res);
        req.on('close', () => clients.delete(res));
      });
      server.middlewares.use('/api/beacons', beacons.middleware);
      server.middlewares.use('/api/config', (_req, res) => {
        let certHash = '';
        try { certHash = readFileSync(certHashFile, 'utf8').trim(); } catch { /* none */ }
        res.setHeader('content-type', 'application/json');
        res.setHeader('cache-control', 'no-store');
        res.end(JSON.stringify({ relayUrl, certHash, adSignaling: adSignaling(beacons) }));
      });
    },
  };
}

export default {
  root: here,
  plugins: [demoApi()],
  define: { __PLAYA_BUILD__: JSON.stringify('moq-scte35-demo') },
  // No file watcher: watching deps/ can exhaust the inotify limit.
  server: { port: Number(process.env.WEB_PORT ?? 5180), fs: { allow: [here, playa] }, watch: null },
  optimizeDeps: { esbuildOptions: { target: 'es2022' } },
  build: { target: 'es2022' },
  resolve: {
    alias: {
      '@openmoq/transport/trace-recorder': pkg('transport', 'qlog/trace-recorder.ts'),
      '@openmoq/transport': pkg('transport'),
      '@openmoq/webtransport/stats': pkg('webtransport', 'stats.ts'),
      '@openmoq/webtransport': pkg('webtransport'),
      // The page's own layer over the package: it keeps the records whole.
      '@openmoq/msf-original': pkg('msf'),
      '@openmoq/msf': resolve(here, 'src/msf-records.ts'),
      '@openmoq/loc': pkg('loc'),
      '@openmoq/locmaf': pkg('locmaf'),
      '@openmoq/playback': pkg('playback'),
      '@openmoq/devtools/player': pkg('devtools', 'player.ts'),
      '@openmoq/devtools': pkg('devtools'),
      '@openmoq/player/diagnostics': pkg('player', 'media-diagnostics.ts'),
      '@openmoq/player': pkg('player'),
      '@openmoq/browser': pkg('browser'),
      '@openmoq/playa': pkg('playa'),
    },
  },
};
