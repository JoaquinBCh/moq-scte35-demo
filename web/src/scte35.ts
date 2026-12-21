/**
 * Minimal SCTE 35 splice_info_section() decoder for the demo UI.
 * Mirrors libscte35 (C): splice_null, splice_insert, time_signal and
 * segmentation descriptors; encrypted sections are reported, not decoded.
 */

export interface SpliceInsert {
  eventId: number;
  cancel: boolean;
  outOfNetwork: boolean;
  immediate: boolean;
  ptsTime?: number;          // 90 kHz, 33 bits
  breakDuration?: number;    // 90 kHz
  autoReturn?: boolean;
  uniqueProgramId?: number;
  availNum?: number;
  availsExpected?: number;
}

export interface Segmentation {
  eventId: number;
  cancel: boolean;
  typeId?: number;
  duration?: number;         // 90 kHz
  upidType?: number;
  upid?: string;             // hex
  segmentNum?: number;
  segmentsExpected?: number;
}

export interface SpliceInfo {
  ptsAdjustment: number;
  commandType: number;
  command: string;
  insert?: SpliceInsert;
  timeSignalPts?: number;
  segmentation: Segmentation[];
  crcOk: boolean;
  /** Derived: opens a break (out-of-network insert or a *_START segmentation). */
  breakStart: boolean;
  breakEnd: boolean;
  durationMs?: number;
  ptsMs?: number;
}

const COMMANDS: Record<number, string> = {
  0x00: 'splice_null', 0x04: 'splice_schedule', 0x05: 'splice_insert',
  0x06: 'time_signal', 0x07: 'bandwidth_reservation', 0xff: 'private_command',
};

export const SEGMENTATION_TYPES: Record<number, string> = {
  0x10: 'Program Start', 0x11: 'Program End',
  0x22: 'Break Start', 0x23: 'Break End',
  0x30: 'Provider Ad Start', 0x31: 'Provider Ad End',
  0x32: 'Distributor Ad Start', 0x33: 'Distributor Ad End',
  0x34: 'Provider PO Start', 0x35: 'Provider PO End',
  0x36: 'Distributor PO Start', 0x37: 'Distributor PO End',
};
const SEG_START = new Set([0x22, 0x30, 0x32, 0x34, 0x36]);
const SEG_END = new Set([0x23, 0x31, 0x33, 0x35, 0x37]);
const SUB_SEGMENT_TYPES = new Set([0x34, 0x36, 0x38, 0x3a, 0x44, 0x46]);

class BitReader {
  private bit = 0;
  constructor(private readonly buf: Uint8Array, private readonly end = buf.length) {}
  get bytePos(): number { return this.bit >> 3; }
  seekByte(pos: number): void { this.bit = pos * 8; }
  read(n: number): number {
    // Numbers stay exact up to 2^53; the widest SCTE-35 field is 40 bits.
    let v = 0;
    for (let i = 0; i < n; i++) {
      const byte = this.bit >> 3;
      if (byte >= this.end) throw new Error('truncated section');
      v = v * 2 + ((this.buf[byte]! >> (7 - (this.bit & 7))) & 1);
      this.bit++;
    }
    return v;
  }
  flag(): boolean { return this.read(1) === 1; }
}

export function crc32Mpeg2(buf: Uint8Array, len = buf.length): number {
  let crc = 0xffffffff;
  for (let i = 0; i < len; i++) {
    crc ^= buf[i]! << 24;
    for (let b = 0; b < 8; b++) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
  }
  return crc >>> 0;
}

function spliceTime(r: BitReader): number | undefined {
  if (r.flag()) { r.read(6); return r.read(33); }
  r.read(7);
  return undefined;
}

function readInsert(r: BitReader): SpliceInsert {
  const eventId = r.read(32);
  const cancel = r.flag();
  r.read(7);
  const out: SpliceInsert = { eventId, cancel, outOfNetwork: false, immediate: false };
  if (cancel) return out;
  out.outOfNetwork = r.flag();
  const programSplice = r.flag();
  const hasDuration = r.flag();
  out.immediate = r.flag();
  r.read(4);
  if (programSplice && !out.immediate) {
    const pts = spliceTime(r);
    if (pts !== undefined) out.ptsTime = pts;
  } else if (!programSplice) {
    const count = r.read(8);
    for (let i = 0; i < count; i++) {
      r.read(8);
      if (!out.immediate) {
        const pts = spliceTime(r);
        if (i === 0 && pts !== undefined) out.ptsTime = pts;
      }
    }
  }
  if (hasDuration) {
    out.autoReturn = r.flag();
    r.read(6);
    out.breakDuration = r.read(33);
  }
  out.uniqueProgramId = r.read(16);
  out.availNum = r.read(8);
  out.availsExpected = r.read(8);
  return out;
}

function readSegmentation(body: Uint8Array): Segmentation {
  const r = new BitReader(body);
  const seg: Segmentation = { eventId: r.read(32), cancel: r.flag() };
  r.read(7);
  if (seg.cancel) return seg;
  const programSeg = r.flag();
  const hasDuration = r.flag();
  r.read(6);
  if (!programSeg) {
    const count = r.read(8);
    for (let i = 0; i < count; i++) r.read(48);
  }
  if (hasDuration) seg.duration = r.read(40);
  seg.upidType = r.read(8);
  const upidLen = r.read(8);
  let upid = '';
  for (let i = 0; i < upidLen; i++) upid += r.read(8).toString(16).padStart(2, '0');
  seg.upid = upid;
  seg.typeId = r.read(8);
  seg.segmentNum = r.read(8);
  seg.segmentsExpected = r.read(8);
  if (seg.typeId !== undefined && SUB_SEGMENT_TYPES.has(seg.typeId) && r.bytePos + 2 <= body.length) {
    r.read(16);
  }
  return seg;
}

export function decodeSpliceInfo(buf: Uint8Array): SpliceInfo {
  const r = new BitReader(buf);
  if (r.read(8) !== 0xfc) throw new Error('not a splice_info_section (table_id)');
  r.read(4);
  const total = r.read(12) + 3;
  if (total > buf.length) throw new Error('truncated section');
  const body = new BitReader(buf, total - 4);
  body.seekByte(3);
  body.read(8);
  if (body.flag()) throw new Error('encrypted section');
  body.read(6);
  const ptsAdjustment = body.read(33);
  body.read(8 + 12);
  const cmdLen = body.read(12);
  const commandType = body.read(8);
  const cmdStart = body.bytePos;
  const info: SpliceInfo = {
    ptsAdjustment, commandType, command: COMMANDS[commandType] ?? 'unknown',
    segmentation: [], crcOk: false, breakStart: false, breakEnd: false,
  };
  if (commandType === 0x05) info.insert = readInsert(body);
  else if (commandType === 0x06) {
    const pts = spliceTime(body);
    if (pts !== undefined) info.timeSignalPts = pts;
  }
  if (cmdLen !== 0xfff) body.seekByte(cmdStart + cmdLen);
  const descLen = body.read(16);
  let off = body.bytePos;
  const descEnd = off + descLen;
  while (off + 2 <= descEnd) {
    const tag = buf[off]!, len = buf[off + 1]!;
    const id = buf.subarray(off + 2, off + 6);
    if (tag === 0x02 && len >= 4 && String.fromCharCode(...id) === 'CUEI') {
      info.segmentation.push(readSegmentation(buf.subarray(off + 6, off + 2 + len)));
    }
    off += 2 + len;
  }
  const crc = ((buf[total - 4]! << 24) | (buf[total - 3]! << 16) | (buf[total - 2]! << 8) | buf[total - 1]!) >>> 0;
  info.crcOk = crc === crc32Mpeg2(buf, total - 4);

  const ins = info.insert;
  if (ins && !ins.cancel) {
    info.breakStart = ins.outOfNetwork;
    info.breakEnd = !ins.outOfNetwork;
    if (ins.breakDuration !== undefined) info.durationMs = ins.breakDuration / 90;
    if (ins.ptsTime !== undefined) info.ptsMs = ((ins.ptsTime + ptsAdjustment) % 2 ** 33) / 90;
  }
  for (const s of info.segmentation) {
    if (s.cancel || s.typeId === undefined) continue;
    if (SEG_START.has(s.typeId)) info.breakStart = true;
    if (SEG_END.has(s.typeId)) info.breakEnd = true;
    if (info.durationMs === undefined && s.duration !== undefined) info.durationMs = s.duration / 90;
  }
  if (info.timeSignalPts !== undefined) info.ptsMs = ((info.timeSignalPts + ptsAdjustment) % 2 ** 33) / 90;
  return info;
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

/** One-line human summary for the event log. */
export function describe(info: SpliceInfo): string {
  const parts = [info.command];
  if (info.insert) {
    const i = info.insert;
    parts.push(`event ${i.eventId}`);
    if (i.cancel) parts.push('CANCEL');
    else parts.push(i.outOfNetwork ? 'OUT' : 'IN', i.immediate ? 'immediate' : '');
  }
  for (const s of info.segmentation) {
    parts.push(s.typeId !== undefined ? (SEGMENTATION_TYPES[s.typeId] ?? `seg 0x${s.typeId.toString(16)}`) : 'seg cancel');
  }
  if (info.durationMs !== undefined) parts.push(`${(info.durationMs / 1000).toFixed(1)} s`);
  if (!info.crcOk) parts.push('CRC MISMATCH');
  return parts.filter(Boolean).join(' · ');
}
