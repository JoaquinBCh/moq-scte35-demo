// Vite config for the demo page. It imports nothing from 'vite', so it runs
// with the Vite of deps/moq-playa/examples (scripts/web.sh).
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { demoApi } from './api.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const playa = process.env.PLAYA_DIR ?? resolve(here, '../deps/moq-playa');
const pkg = (name, file = 'index.ts') => resolve(playa, 'packages', name, 'src', file);

/** The API of api.mjs, on Vite's own server. */
const api = {
  name: 'scte35-demo-api',
  configureServer(server) {
    const { handle, close } = demoApi();
    server.httpServer?.on('close', close);
    server.middlewares.use((req, res, next) => { if (!handle(req, res)) next(); });
  },
};

export default {
  root: here,
  plugins: [api],
  define: { __PLAYA_BUILD__: JSON.stringify('moq-scte35-demo') },
  // No file watcher: watching deps/ can exhaust the inotify limit.
  server: { port: Number(process.env.WEB_PORT ?? 5180), fs: { allow: [here, playa] }, watch: null },
  optimizeDeps: { esbuildOptions: { target: 'es2022' } },
  build: {
    target: 'es2022',
    outDir: resolve(here, '../build/web'),
    emptyOutDir: true,
  },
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
