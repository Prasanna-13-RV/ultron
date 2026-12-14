import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  b64uDecode,
  b64uEncode,
  buildAad,
  CryptoError,
  deriveKeys,
  importMasterKey,
  isValidId,
  newId,
  open,
  seal,
  type Bytes,
  type DerivedKeys,
  type Direction,
  type Envelope,
  type Kind,
} from "./crypto";

interface VectorCase {
  name: string;
  direction: Direction;
  kind: Kind;
  ref: string;
  plaintext: Record<string, unknown>;
  envelope: Envelope;
  aad: string;
}
interface Vectors {
  masterKeyHex: string;
  masterKeyB64u: string;
  deviceId: string;
  jobId: string;
  derived: { c2lHex: string; l2cHex: string };
  cases: VectorCase[];
}

const vectorsPath = fileURLToPath(new URL("../../../protocol/test-vectors.json", import.meta.url));
const vectors = JSON.parse(readFileSync(vectorsPath, "utf8")) as Vectors;

const hexToBytes = (hex: string): Bytes => {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
};
const bytesToHex = (b: ArrayBuffer): string =>
  Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");

async function keysFor(extractable: boolean): Promise<DerivedKeys> {
  const master = await importMasterKey(hexToBytes(vectors.masterKeyHex));
  return deriveKeys(master, { extractable });
}
const keyFor = (k: DerivedKeys, dir: Direction) => (dir === "c2l" ? k.c2l : k.l2c);
const aadOf = (c: VectorCase, over: Partial<{ dir: Direction; deviceId: string; jobId: string; kind: Kind; ref: string }> = {}) =>
  buildAad(over.dir ?? c.direction, over.deviceId ?? vectors.deviceId, over.jobId ?? vectors.jobId, over.kind ?? c.kind, over.ref ?? c.ref);

describe("test vectors", () => {
  it("has the expected cases", () => {
    expect(vectors.cases.length).toBeGreaterThanOrEqual(4);
  });

  it("master key hex and base64url agree", () => {
    expect(b64uEncode(hexToBytes(vectors.masterKeyHex))).toBe(vectors.masterKeyB64u);
    expect(bytesToHex(b64uDecode(vectors.masterKeyB64u).buffer)).toBe(vectors.masterKeyHex);
  });

  it("derives the vector c2l and l2c keys (extractable import, test only)", async () => {
    const keys = await keysFor(true);
    expect(bytesToHex(await crypto.subtle.exportKey("raw", keys.c2l))).toBe(vectors.derived.c2lHex);
    expect(bytesToHex(await crypto.subtle.exportKey("raw", keys.l2c))).toBe(vectors.derived.l2cHex);
  });

  it("production keys are non-extractable", async () => {
    const master = await importMasterKey(hexToBytes(vectors.masterKeyHex));
    expect(master.extractable).toBe(false);
    const keys = await deriveKeys(master);
    expect(keys.c2l.extractable).toBe(false);
    expect(keys.l2c.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("raw", keys.c2l)).rejects.toThrow();
  });

  for (const c of vectors.cases) {
    describe(c.name, () => {
      it("builds the vector AAD", () => {
        expect(new TextDecoder().decode(aadOf(c))).toBe(c.aad);
      });

      it("decrypts the vector envelope to the vector plaintext", async () => {
        const keys = await keysFor(false);
        const data = await open(keyFor(keys, c.direction), c.envelope, aadOf(c));
        expect(data).toEqual(c.plaintext);
      });

      it("re-seals with the vector nonce to the identical envelope", async () => {
        const keys = await keysFor(false);
        const env = await seal(keyFor(keys, c.direction), c.plaintext, aadOf(c), b64uDecode(c.envelope.n));
        expect(env).toEqual(c.envelope);
      });

      it("fails with a wrong deviceId in the AAD", async () => {
        const keys = await keysFor(false);
        const aad = aadOf(c, { deviceId: "dev0123456789ABCE" });
        await expect(open(keyFor(keys, c.direction), c.envelope, aad)).rejects.toBeInstanceOf(CryptoError);
      });

      it("fails with a wrong jobId in the AAD", async () => {
        const keys = await keysFor(false);
        const aad = aadOf(c, { jobId: "job0123456789ABCE" });
        await expect(open(keyFor(keys, c.direction), c.envelope, aad)).rejects.toBeInstanceOf(CryptoError);
      });

      it("fails with a wrong kind in the AAD", async () => {
        const keys = await keysFor(false);
        const kind: Kind = c.kind === "event" ? "approval" : "event";
        const aad = aadOf(c, { kind });
        await expect(open(keyFor(keys, c.direction), c.envelope, aad)).rejects.toBeInstanceOf(CryptoError);
      });

      it("fails with a wrong ref in the AAD", async () => {
        const keys = await keysFor(false);
        const aad = aadOf(c, { ref: c.ref === "" ? "x" : c.ref + "x" });
        await expect(open(keyFor(keys, c.direction), c.envelope, aad)).rejects.toBeInstanceOf(CryptoError);
      });

      it("fails with the opposite direction in the AAD", async () => {
        const keys = await keysFor(false);
        const aad = aadOf(c, { dir: c.direction === "c2l" ? "l2c" : "c2l" });
        await expect(open(keyFor(keys, c.direction), c.envelope, aad)).rejects.toBeInstanceOf(CryptoError);
      });

      it("fails with the key of the other direction", async () => {
        const keys = await keysFor(false);
        const wrong = c.direction === "c2l" ? keys.l2c : keys.c2l;
        await expect(open(wrong, c.envelope, aadOf(c))).rejects.toBeInstanceOf(CryptoError);
      });

      it("fails with a different master key", async () => {
        const other = await importMasterKey(new Uint8Array(32).fill(9));
        const keys = await deriveKeys(other);
        await expect(open(keyFor(keys, c.direction), c.envelope, aadOf(c))).rejects.toBeInstanceOf(CryptoError);
      });

      it("fails when a ciphertext bit is flipped", async () => {
        const keys = await keysFor(false);
        const ct = b64uDecode(c.envelope.c);
        ct[0] = (ct[0] ?? 0) ^ 0x01;
        const env = { ...c.envelope, c: b64uEncode(ct) };
        await expect(open(keyFor(keys, c.direction), env, aadOf(c))).rejects.toBeInstanceOf(CryptoError);
      });

      it("fails when a tag bit is flipped", async () => {
        const keys = await keysFor(false);
        const ct = b64uDecode(c.envelope.c);
        ct[ct.length - 1] = (ct[ct.length - 1] ?? 0) ^ 0x80;
        const env = { ...c.envelope, c: b64uEncode(ct) };
        await expect(open(keyFor(keys, c.direction), env, aadOf(c))).rejects.toBeInstanceOf(CryptoError);
      });
    });
  }
});

describe("envelope validation", () => {
  it("rejects malformed envelopes with CryptoError", async () => {
    const keys = await keysFor(false);
    const aad = buildAad("l2c", vectors.deviceId, vectors.jobId, "event", "1");
    for (const bad of [null, "x", {}, { v: 2, n: "AAAAAAAAAAAAAAAA", c: "AAAAAAAAAAAAAAAAAAAAAA" }, { v: 1, n: "AA", c: "AA" }, { v: 1, n: 5, c: 6 }, { v: 1, n: "!!!!", c: "!!!!" }]) {
      await expect(open(keys.l2c, bad, aad)).rejects.toBeInstanceOf(CryptoError);
    }
  });

  it("round-trips unicode with random nonces", async () => {
    const keys = await keysFor(false);
    const aad = buildAad("c2l", vectors.deviceId, vectors.jobId, "job");
    const payload = { text: "héllo 🌍 \u2028 ✓", ts: 1, mode: "local" };
    const a = await seal(keys.c2l, payload, aad);
    const b = await seal(keys.c2l, payload, aad);
    expect(a.n).not.toBe(b.n);
    expect(await open(keys.c2l, a, aad)).toEqual(payload);
  });

  it("rejects payloads that are not JSON objects", async () => {
    const keys = await keysFor(false);
    const aad = buildAad("c2l", vectors.deviceId, vectors.jobId, "job");
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad, tagLength: 128 }, keys.c2l, new TextEncoder().encode("[1,2]"));
    const env = { v: 1, n: b64uEncode(iv), c: b64uEncode(new Uint8Array(ct)) };
    await expect(open(keys.c2l, env, aad)).rejects.toBeInstanceOf(CryptoError);
  });
});

describe("helpers", () => {
  it("newId is 22 base64url chars, 16 bytes, unique", () => {
    const a = newId();
    expect(a).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(b64uDecode(a).length).toBe(16);
    expect(newId()).not.toBe(a);
    expect(isValidId(a)).toBe(true);
  });

  it("base64url helpers are strict and unpadded", () => {
    expect(b64uEncode(new Uint8Array([251, 255, 254]))).toBe("-__-");
    expect(Array.from(b64uDecode("-__-"))).toEqual([251, 255, 254]);
    expect(() => b64uDecode("ab=")).toThrow(CryptoError);
    expect(() => b64uDecode("a+b/")).toThrow(CryptoError);
    expect(() => b64uDecode("abcde")).toThrow(CryptoError);
  });

  it("buildAad validates its inputs like the core does", () => {
    expect(() => buildAad("c2l", "short", vectors.jobId, "job")).toThrow(CryptoError);
    expect(() => buildAad("c2l", vectors.deviceId, vectors.jobId, "job", "bad|ref")).toThrow(CryptoError);
    expect(() => buildAad("x" as Direction, vectors.deviceId, vectors.jobId, "job")).toThrow(CryptoError);
    expect(() => buildAad("c2l", vectors.deviceId, vectors.jobId, "nope" as Kind)).toThrow(CryptoError);
  });
});
