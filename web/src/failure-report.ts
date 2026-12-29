/**
 * Tells the distributor that this player refused a record, or found no track.
 * Its requests are held then, and a count of requests cannot show the ones
 * that never came. It says which record and why, under the same pseudonym as
 * the requests, and nothing else. The address comes from the page's own
 * server: never from a record, least of all from one that was refused.
 */
import type { Refusal } from './record-feed.js';

const MAX_REPORTS = 50;

export class FailureReporter {
  private readonly told = new Set<string>();

  constructor(private readonly url: string, private readonly channel: string, private readonly clientId: string) {}

  /** Reports sent. */
  get count(): number {
    return this.told.size;
  }

  /** Once for each record and reason, although the track repeats it. */
  report({ code, kid, m }: Refusal): void {
    const q = new URLSearchParams({ channel: this.channel, code });
    if (kid !== undefined) q.set('kid', kid);
    if (m !== undefined) q.set('m', String(m));
    const key = q.toString();
    if (this.told.has(key) || this.told.size >= MAX_REPORTS) return;
    this.told.add(key);
    q.set('cid', this.clientId);
    // Best effort: there is nobody to tell that this failed.
    fetch(`${this.url}?${q}`, { credentials: 'omit', cache: 'no-store', keepalive: true }).catch(() => {});
  }
}
