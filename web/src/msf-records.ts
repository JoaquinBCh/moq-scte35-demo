/**
 * @openmoq/msf for the page (see the alias in vite.config.mjs): the same
 * package, except that a parsed event timeline record also keeps the object
 * as it came. moq-playa hands over the index and data of a record and drops
 * the rest, and the signature of an ad creative signaling record is a member
 * of its own (sig) over the whole record.
 */
import { parseEventTimeline as parse } from '@openmoq/msf-original';

export * from '@openmoq/msf-original';

export function parseEventTimeline(...args: Parameters<typeof parse>): ReturnType<typeof parse> {
  const records = parse(...args);
  const [json] = args;
  const wire = JSON.parse(typeof json === 'string' ? json : new TextDecoder().decode(json)) as unknown[];
  return records.map((r, i) => ({ ...r, wire: wire[i] }));
}
