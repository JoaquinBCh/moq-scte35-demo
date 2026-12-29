/**
 * The signature of an ad creative signaling record
 * (draft-riedl-moq-ad-creative-signaling-02, 4.5): a detached JWS, Ed25519,
 * over the canonical form of the record without its sig member. The key set
 * comes from outside MOQ (/api/config), never from the record.
 */

/** What the page is given to check records with. */
export interface KeyProvision {
  readonly keys: readonly (JsonWebKey & { readonly kid?: string })[];
  /** The one kid to accept, when the set has keys of other channels too. */
  readonly kid?: string;
  /** Refuse records signed longer ago than this. */
  readonly maxAgeSec?: number;
  /** How far ahead of this clock a signing time may be. */
  readonly clockSkewSec?: number;
}

/** Why a record was refused: a code to report, and the reason in words. */
export class RecordError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

/** The kid a record names, whether or not it verifies. */
export function kidOf(record: Readonly<Record<string, unknown>>): string | null {
  try {
    const header = JSON.parse(new TextDecoder().decode(fromBase64url(String(record['sig']).split('.')[0]!))) as { kid?: unknown };
    return typeof header.kid === 'string' ? header.kid : null;
  } catch {
    return null;
  }
}

/**
 * RFC 8785 for the JSON that JSON.parse gives: members sorted by UTF-16 code
 * units, numbers and strings as ECMAScript writes them.
 */
export function canonicalize(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalize).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonicalize(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

function fromBase64url(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/**
 * Check a record as the draft lists it: sig well formed, alg permitted, kid
 * in the key set, signature over the canonical record, and age. Returns the
 * kid; throws with the reason when any check fails.
 */
export async function verifyRecord(
  record: Readonly<Record<string, unknown>>, provision: KeyProvision, nowMs = Date.now(),
): Promise<string> {
  const { sig, ...payload } = record;
  if (typeof sig !== 'string') throw new RecordError('SigMissing', 'no sig');
  const parts = /^([A-Za-z0-9_-]+)\.\.([A-Za-z0-9_-]+)$/.exec(sig);
  if (!parts) throw new RecordError('SigMalformed', 'sig is not a detached JWS');
  const [, head, value] = parts as unknown as [string, string, string];
  let header: Record<string, unknown>;
  try {
    header = JSON.parse(new TextDecoder().decode(fromBase64url(head))) as Record<string, unknown>;
  } catch {
    throw new RecordError('SigMalformed', 'the header of sig is not JSON');
  }
  // Only Ed25519: "none" and the MAC algorithms must be refused, and a key
  // that the header brings along (jwk, jku, x5c, x5u) is not looked at.
  if (header['alg'] !== 'EdDSA') throw new RecordError('AlgNotPermitted', `alg ${String(header['alg'])} not permitted`);
  const crit = header['crit'];
  if (header['b64'] !== false || !Array.isArray(crit) || crit.length !== 1 || crit[0] !== 'b64')
    throw new RecordError('SigMalformed', 'the payload must be unencoded (b64)');
  const kid = header['kid'];
  const jwk = provision.keys.find((k) => k.kid === kid && k.kty === 'OKP' && k.crv === 'Ed25519');
  if (typeof kid !== 'string' || !jwk) throw new RecordError('UnknownKid', `unknown kid ${String(kid)}`);
  if (provision.kid !== undefined && kid !== provision.kid) throw new RecordError('WrongChannel', `kid ${kid} is not this channel's`);

  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', x: jwk.x! }, 'Ed25519', false, ['verify']);
  } catch {
    throw new RecordError('NoCrypto', 'this browser cannot use the Ed25519 key');
  }
  const input = new TextEncoder().encode(`${head}.${canonicalize(payload)}`);
  if (!await crypto.subtle.verify('Ed25519', key, fromBase64url(value), input))
    throw new RecordError('BadSignature', 'the signature does not verify');

  if (provision.maxAgeSec !== undefined) {
    const iat = header['iat'];
    if (typeof iat !== 'number') throw new RecordError('NoIat', 'no signing time (iat)');
    const age = nowMs / 1000 - iat;
    if (age > provision.maxAgeSec) throw new RecordError('Stale', `signed ${Math.round(age)} s ago`);
    if (-age > (provision.clockSkewSec ?? 0)) throw new RecordError('Stale', `signed ${Math.round(-age)} s in the future`);
  }
  return kid;
}
