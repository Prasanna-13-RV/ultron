// ULTRON protocol v1, section 3: HKDF-SHA256 + AES-256-GCM, WebCrypto only.
// Reference implementation: agent/ultron_agent/crypto.py. Must stay byte-for-byte interoperable.

export type Bytes = Uint8Array<ArrayBuffer>;
export type Direction = "c2l" | "l2c";
export type Kind = "job" | "approval" | "event";

export interface Envelope {
  v: 1;
  n: string;
  c: string;
}

export interface DerivedKeys {
  c2l: CryptoKey;
  l2c: CryptoKey;
}

export class CryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CryptoError";
  }
}

export const VERSION = 1;
export const MAX_PLAINTEXT = 64 * 1024;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const REF_RE = /^[A-Za-z0-9_-]{1,64}$/;
const B64U_RE = /^[A-Za-z0-9_-]*$/;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

// ---------------------------------------------------------------- base64url

export function b64uEncode(data: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < data.length; i += 0x8000) {
    bin += String.fromCharCode(...data.subarray(i, i + 0x8000));
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64uDecode(text: string): Bytes {
  if (typeof text !== "string" || !B64U_RE.test(text) || text.length % 4 === 1) {
    throw new CryptoError("not base64url");
  }
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---------------------------------------------------------------- ids

export function isValidId(value: unknown): value is string {
  return typeof value === "string" && ID_RE.test(value);
}

/** 128 random bits, base64url (22 chars): device, job and approval ids. */
export function newId(): string {
  return b64uEncode(crypto.getRandomValues(new Uint8Array(16)));
}

// ---------------------------------------------------------------- keys

/** Import the 32-byte master key `K` as non-extractable HKDF key material. */
export async function importMasterKey(raw: Bytes): Promise<CryptoKey> {
  if (raw.length !== 32) throw new CryptoError("master key must be 32 bytes");
  return crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]);
}

async function deriveOne(master: CryptoKey, direction: Direction, extractable: boolean): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(0),
      info: encoder.encode(`ultron/v1/${direction}`),
    },
    master,
    { name: "AES-GCM", length: 256 },
    extractable,
    ["encrypt", "decrypt"],
  );
}

/** Derive both directional AES-GCM keys. `extractable` exists for tests only. */
export async function deriveKeys(master: CryptoKey, opts: { extractable?: boolean } = {}): Promise<DerivedKeys> {
  const extractable = opts.extractable === true;
  const [c2l, l2c] = await Promise.all([
    deriveOne(master, "c2l", extractable),
    deriveOne(master, "l2c", extractable),
  ]);
  return { c2l, l2c };
}

// ---------------------------------------------------------------- AAD

/** `ultron/v1|<dir>|<deviceId>|<jobId>|<kind>|<ref>` as UTF-8 bytes. */
export function buildAad(direction: Direction, deviceId: string, jobId: string, kind: Kind, ref = ""): Bytes {
  if (direction !== "c2l" && direction !== "l2c") throw new CryptoError("unknown direction");
  if (!isValidId(deviceId) || !isValidId(jobId)) throw new CryptoError("bad id");
  if (kind !== "job" && kind !== "approval" && kind !== "event") throw new CryptoError("bad kind");
  if (ref !== "" && !REF_RE.test(ref)) throw new CryptoError("bad ref");
  return encoder.encode(`ultron/v1|${direction}|${deviceId}|${jobId}|${kind}|${ref}`);
}

// ---------------------------------------------------------------- seal / open

/** Encrypt a JSON object. `nonce` is for test vectors only; production always uses random bytes. */
export async function seal(
  key: CryptoKey,
  payload: Record<string, unknown>,
  aad: Bytes,
  nonce?: Bytes,
): Promise<Envelope> {
  const raw = encoder.encode(JSON.stringify(payload));
  if (raw.length > MAX_PLAINTEXT) throw new CryptoError("payload too large");
  const iv: Bytes = nonce ?? crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  if (iv.length !== NONCE_BYTES) throw new CryptoError("nonce must be 12 bytes");
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad, tagLength: 128 }, key, raw);
  return { v: VERSION, n: b64uEncode(iv), c: b64uEncode(new Uint8Array(ct)) };
}

/** Decrypt and authenticate. Throws CryptoError on any problem, never returns unauthenticated data. */
export async function open(key: CryptoKey, env: unknown, aad: Bytes): Promise<Record<string, unknown>> {
  if (typeof env !== "object" || env === null || (env as { v?: unknown }).v !== VERSION) {
    throw new CryptoError("unsupported envelope");
  }
  const { n, c } = env as { n?: unknown; c?: unknown };
  if (typeof n !== "string" || typeof c !== "string") throw new CryptoError("bad envelope");
  const iv = b64uDecode(n);
  const ct = b64uDecode(c);
  if (iv.length !== NONCE_BYTES || ct.length < TAG_BYTES || ct.length > MAX_PLAINTEXT + TAG_BYTES) {
    throw new CryptoError("bad envelope size");
  }
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: aad, tagLength: 128 }, key, ct);
  } catch {
    throw new CryptoError("authentication failed");
  }
  let data: unknown;
  try {
    data = JSON.parse(decoder.decode(plain));
  } catch {
    throw new CryptoError("payload is not JSON");
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new CryptoError("payload is not an object");
  }
  return data as Record<string, unknown>;
}
