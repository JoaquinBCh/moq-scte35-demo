/**
 * Reload the page when the picture stops. The servers do not reconnect: when
 * one starts again (the broadcast TS ends, a key is replaced) its output
 * ends, and only a new page follows the next one.
 */

const EVERY_MS = 1000;
/** Without a new frame for this long, the stream is over. */
const STALLED_MS = 8000;
/** The first frame can take this long: the servers may be starting. */
const FIRST_FRAME_MS = 20_000;
/** Reloads in a row that showed nothing: by then it is not a restart. */
const FRUITLESS_MAX = 5;
const STORE = 'fruitless-reloads';

/** Says when to reload, given the time and the frame on screen. */
export class StallDetector {
  private frame: bigint | null = null;
  private since: number;
  private started = false;

  constructor(now: number) {
    this.since = now;
  }

  /** @p frame identifies the one on screen; null if there is none.
   *  @p watched is false while the browser draws nothing (a hidden tab). */
  stalled(now: number, frame: bigint | null, watched: boolean): boolean {
    if (!watched) {
      this.since = now;
      return false;
    }
    if (frame !== null && frame !== this.frame) {
      this.frame = frame;
      this.since = now;
      this.started = true;
      return false;
    }
    return now - this.since >= (this.started ? STALLED_MS : FIRST_FRAME_MS);
  }

  get playing(): boolean {
    return this.started;
  }
}

/** Watch @p frame, and reload once the picture stops and the server answers. */
export function reloadOnStall(frame: () => bigint | null, log: (msg: string) => void): void {
  const detector = new StallDetector(Date.now());
  const fruitless = Number(sessionStorage.getItem(STORE) ?? 0);
  if (fruitless >= FRUITLESS_MAX) log('the page stops reloading itself after this try');
  let asking = false;

  const check = async (): Promise<void> => {
    const stalled = detector.stalled(Date.now(), frame(), document.visibilityState === 'visible');
    if (detector.playing) sessionStorage.removeItem(STORE);
    if (!stalled || asking || (!detector.playing && fruitless >= FRUITLESS_MAX)) return;
    asking = true;
    try {
      // While the server is down a reload would leave no page to try again.
      const r = await fetch('/api/config', { cache: 'no-store' });
      if (!r.ok) return;
      if (!detector.playing) sessionStorage.setItem(STORE, String(fruitless + 1));
      location.reload();
    } catch { /* not up yet */ } finally {
      asking = false;
    }
  };
  window.setInterval(() => void check(), EVERY_MS);
}
