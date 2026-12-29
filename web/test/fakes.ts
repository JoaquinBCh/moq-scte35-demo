// What the controllers' tests share: a player that only says what is on
// screen, and signed records.
import { generateKeyPairSync, sign } from 'node:crypto';
import { vi } from 'vitest';

import { canonicalize } from '../src/record-sig.js';

type Handler = (e: Record<string, unknown>) => void;

/** A player whose frame on screen the test sets. */
export class FakePlayer {
  readonly handlers = new Map<string, Handler>();
  readonly engine = { on: (ev: string, cb: Handler) => { this.handlers.set(ev, cb); } };
  frameMs: number | null = null;
  seekable = true;
  calls: string[] = [];
  get videoPresentation() { return { frameTimestampUs: this.frameMs === null ? null : BigInt(Math.round(this.frameMs)) * 1000n }; }
  on(ev: string, cb: Handler): void { this.handlers.set(ev, cb); }
  emit(ev: string, e: Record<string, unknown> = {}): void { this.handlers.get(ev)?.(e); }
  load() { return Promise.resolve(); }
  seek(ms: number) { this.calls.push(`seek ${Math.round(ms)}`); return Promise.resolve(); }
  destroy() { this.calls.push('destroy'); return Promise.resolve(); }
  play() { this.calls.push('play'); }
  pause() { this.calls.push('pause'); }
  mute() {}
  unmute() { return Promise.resolve(); }
}

export const T0 = Date.UTC(2026, 11, 29, 12);
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
export const keys = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'ch' } as JsonWebKey & { kid: string }], kid: 'ch' };

export function signed(record: Record<string, unknown>): Record<string, unknown> {
  const head = Buffer.from('{"alg":"EdDSA","kid":"ch","b64":false,"crit":["b64"]}').toString('base64url');
  const value = sign(null, Buffer.from(`${head}.${canonicalize(record)}`), privateKey).toString('base64url');
  return { ...record, sig: `${head}..${value}` };
}

const TYPES = ['loaded', 'impression', 'start', 'firstQuartile', 'midpoint', 'thirdQuartile', 'complete', 'pause', 'resume', 'skip', 'error'];
export const slot = (name: string, start: number, duration: number) => ({
  type: 'linear', start, duration, skipOffset: 3, identifiers: [{ scheme: 'x', value: name }],
  media: [{ id: name, type: 'application/moqt', uri: `moqt://r/p#msf:ads-${name}--catalog` }],
  tracking: TYPES.map((type) => ({ type, urls: [`https://b.example/${name}/${type}`] })),
});
export const record = (...slots: ReturnType<typeof slot>[]) => ({
  M: T0 + 5000, data: { version: 2, type: 'pod', payload: [{
    duration: slots.reduce((n, s) => n + s.duration, 0), slots,
    tracking: ['podStart', 'podEnd'].map((type) => ({ type, urls: [`https://b.example/pod/${type}`] })),
  }] },
});

/** Time stands still at T0 until the test moves it. */
export function fakeClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'], now: T0 });
  vi.stubGlobal('window', globalThis);
}
