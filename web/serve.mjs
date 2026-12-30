// The page and its API for strangers: the built page (scripts/web.sh build)
// from memory, and no Vite. TLS is for whoever is in front (deploy/).
import { createServer } from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { demoApi } from './api.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../build/web');
const port = Number(process.env.WEB_PORT ?? 5180);
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png',
};

/** path -> its content. Only these are served, whatever is asked for. */
const files = new Map(readdirSync(root, { recursive: true, withFileTypes: true })
  .filter((f) => f.isFile())
  .map((f) => {
    const path = join(f.parentPath ?? f.path, f.name);
    return [`/${relative(root, path)}`, readFileSync(path)];
  }));
files.set('/', files.get('/index.html'));

const { handle, close } = demoApi({ open: true });

const server = createServer((req, res) => {
  if (handle(req, res)) return;
  const path = req.url.split('?')[0];
  const body = files.get(path);
  if (!body || (req.method !== 'GET' && req.method !== 'HEAD')) {
    res.statusCode = body ? 405 : 404;
    res.end();
    return;
  }
  res.writeHead(200, {
    'content-type': TYPES[extname(path) || '.html'] ?? 'application/octet-stream',
    'content-length': body.length,
    // The names under assets/ change with their content.
    'cache-control': path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    'x-content-type-options': 'nosniff',
  });
  res.end(req.method === 'HEAD' ? undefined : body);
});
server.listen(port, process.env.WEB_BIND ?? '127.0.0.1', () => console.log(`serving ${files.size} files on ${port}`));

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    close();
    process.exit(0);
  });
}
