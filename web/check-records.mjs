// Checks the objects of an ad-creative track that come on stdin, one per line
// (scripts/check-records.sh), with the page's own code.
//
//   node check-records.mjs KEYS_URL CHANNEL
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const playa = process.env.PLAYA_DIR ?? resolve(here, '../deps/moq-playa');
const vite = createRequire(resolve(playa, 'examples/package.json')).resolve('vite');
const { createServer } = await import(pathToFileURL(vite));

const [keysUrl, channel] = process.argv.slice(2);
const provision = (await (await fetch(keysUrl)).json())[channel];
if (!provision) throw new Error(`${keysUrl} has no keys for ${channel}`);

// Vite only turns the page's TypeScript into modules here: it serves nothing.
const server = await createServer({
  configFile: false, root: here, appType: 'custom', logLevel: 'error',
  server: { middlewareMode: true, watch: null, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true },
});
const { verifyRecord } = await server.ssrLoadModule('/src/record-sig.ts');
const { parseRecord } = await server.ssrLoadModule('/src/ad-signal.ts');

const seen = new Set();
let objects = 0, bad = 0;

async function check(record) {
  try {
    const kid = await verifyRecord(record, provision);
    const ads = parseRecord(record).flatMap((p) => p.slots).map((s) => `${s.name} ${s.durationMs / 1000} s`);
    return `ok   ${record.M}  ${ads.join(' + ')}  ${kid}`;
  } catch (err) {
    bad++;
    return `BAD  ${record?.M}  ${err.code ?? 'BadRecord'}: ${err.message}`;
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  objects++;
  let records;
  try { records = JSON.parse(line); } catch { records = null; }
  if (!Array.isArray(records)) {
    bad++;
    console.log('BAD  an object that is not a JSON array');
    continue;
  }
  for (const r of records) {
    const text = JSON.stringify(r);
    if (seen.has(text)) continue;
    seen.add(text);
    console.log(await check(r ?? {}));
  }
}
await server.close();
console.log(`${channel}: ${objects} objects, ${seen.size} records, ${bad} bad`);
process.exit(bad || !seen.size ? 1 : 0);
