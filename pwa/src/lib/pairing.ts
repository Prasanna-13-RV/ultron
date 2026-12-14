// Pairing fragment: #/pair?o=<officeId>&d=<deviceId>&k=<K base64url>&n=<label>   (PROTOCOL section 1)
import { b64uDecode, CryptoError, type Bytes } from "./crypto";

export const OFFICE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const DEVICE_ID_RE = /^[A-Za-z0-9_-]{22}$/;
const KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const MAX_LABEL = 40;
export const DEFAULT_LABEL = "My laptop";

export interface PairingOffer {
  officeId: string;
  deviceId: string;
  label: string;
  /** Raw master key. Wiped by the importer right after it becomes a non-extractable CryptoKey. */
  key: Bytes;
}

export type PairingParse =
  | { kind: "none" }
  | { kind: "offer"; offer: PairingOffer }
  | { kind: "invalid"; reason: string };

function cleanLabel(raw: string | null): string {
  if (raw === null) return DEFAULT_LABEL;
  // Strip control and bidi/format characters; the label is only ever rendered as text.
  const cleaned = raw
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_LABEL)
    .trim();
  return cleaned || DEFAULT_LABEL;
}

export function parsePairingFragment(hash: string): PairingParse {
  if (!/^#\/?pair(\?|$)/.test(hash)) return { kind: "none" };
  const qIndex = hash.indexOf("?");
  if (qIndex < 0) return { kind: "invalid", reason: "The pairing link is incomplete." };
  const params = new URLSearchParams(hash.slice(qIndex + 1));
  for (const name of ["o", "d", "k"]) {
    if (params.getAll(name).length !== 1) return { kind: "invalid", reason: "The pairing link is incomplete." };
  }
  const officeId = params.get("o") ?? "";
  const deviceId = params.get("d") ?? "";
  const keyText = params.get("k") ?? "";
  if (!OFFICE_ID_RE.test(officeId)) return { kind: "invalid", reason: "The pairing link has an invalid office id." };
  if (!DEVICE_ID_RE.test(deviceId)) return { kind: "invalid", reason: "The pairing link has an invalid device id." };
  if (!KEY_RE.test(keyText)) return { kind: "invalid", reason: "The pairing link has an invalid key." };
  let key: Bytes;
  try {
    key = b64uDecode(keyText);
  } catch (e) {
    if (e instanceof CryptoError) return { kind: "invalid", reason: "The pairing link has an invalid key." };
    throw e;
  }
  if (key.length !== 32) return { kind: "invalid", reason: "The pairing link has an invalid key." };
  return { kind: "offer", offer: { officeId, deviceId, label: cleanLabel(params.get("n")), key } };
}

let pending: PairingParse = { kind: "none" };

/**
 * Called once at startup: parses the fragment, removes it from the address bar and history
 * entry immediately (so the key never lingers there), and hands the result to the app.
 */
export function consumePairingFragment(loc: Location = window.location, hist: History = window.history): PairingParse {
  const result = parsePairingFragment(loc.hash);
  if (result.kind !== "none") {
    hist.replaceState(null, "", loc.pathname + loc.search);
    pending = result;
  }
  return result;
}

/** One-shot accessor so the raw key is held in exactly one place until it is imported. */
export function takePendingPairing(): PairingParse {
  const p = pending;
  pending = { kind: "none" };
  return p;
}

export function wipe(bytes: Uint8Array): void {
  bytes.fill(0);
}
