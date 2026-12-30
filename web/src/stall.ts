/**
 * Start a player again when its picture stops. The servers do not reconnect:
 * when one starts again (the broadcast TS ends, a key is replaced) its output
 * ends, and only a new player follows the next one. The rest of the page, and
 * the other player, go on.
 */

const EVERY_MS = 1000;
/** Without a new frame for this long, the stream is over. */
const STALLED_MS = 8000;
/** The first frame can take this long: the servers may be starting. */
const FIRST_FRAME_MS = 20_000;

/** Says when to start again, given the time and the frame on screen. */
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
}

/** Watch @p frame, and call @p restart each time the picture stops. */
export function restartOnStall(
  name: string, frame: () => bigint | null, restart: () => Promise<void>, log: (msg: string) => void,
): void {
  let detector = new StallDetector(Date.now()), restarting = false;

  const check = async (): Promise<void> => {
    if (restarting || !detector.stalled(Date.now(), frame(), document.visibilityState === 'visible')) return;
    restarting = true;
    log(`the ${name} picture stopped: starting its player again`);
    try {
      await restart();
    } catch (err) {
      log(`the ${name} player did not start: ${(err as Error).message}`);
    } finally {
      detector = new StallDetector(Date.now());
      restarting = false;
    }
  };
  window.setInterval(() => void check(), EVERY_MS);
}
