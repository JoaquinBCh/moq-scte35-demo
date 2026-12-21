// Vite config for the demo page. It imports nothing from 'vite', so it runs
// with the Vite of deps/moq-playa/examples (scripts/web.sh).
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import dgram from 'node:dgram';

const here = dirname(fileURLToPath(import.meta.url));
const playa = process.env.PLAYA_DIR ?? resolve(here, '../deps/moq-playa');
const pkg = (name, file = 'index.ts') => resolve(playa, 'packages', name, 'src', file);

const relayUrl = process.env.RELAY_WT_URL ?? 'https://localhost:4433/moq-relay';
const certHashFile = process.env.RELAY_CERT_SHA256
  ?? resolve(here, '../build/cert/cert.sha256');

const monitorPort = Number(process.env.MONITOR_PORT ?? 5040);

/** Dev-server API: the relay settings, and the ssai-server's state (JSON over
 *  UDP) relayed to the page as Server-Sent Events. It never goes through MOQ
 *  to the player. */
function demoApi() {
  const clients = new Set();
  const recent = [];
  const monitor = dgram.createSocket('udp4');
  monitor.on('message', (msg) => {
    const line = msg.toString('utf8').replace(/\n/g, ' ');
    if (!line.includes('"tick"')) {
      recent.push(line);
      if (recent.length > 50) recent.shift();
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
      server.middlewares.use('/api/config', (_req, res) => {
        let certHash = '';
        try { certHash = readFileSync(certHashFile, 'utf8').trim(); } catch { /* none */ }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ relayUrl, certHash }));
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
      '@openmoq/msf': pkg('msf'),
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
