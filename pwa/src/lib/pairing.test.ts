import { describe, expect, it } from "vitest";
import { b64uEncode } from "./crypto";
import { consumePairingFragment, parsePairingFragment, takePendingPairing } from "./pairing";

const key = b64uEncode(new Uint8Array(32).map((_, i) => i));
const dev = "AAECAwQFBgcICQoLDA0ODw";
const link = (over: Record<string, string | null> = {}) => {
  const p: Record<string, string | null> = { o: "office-1", d: dev, k: key, n: "Work laptop", ...over };
  const qs = Object.entries(p)
    .filter(([, v]) => v !== null)
    .map(([k, v]) => `${k}=${encodeURIComponent(v as string)}`)
    .join("&");
  return `#/pair?${qs}`;
};

describe("parsePairingFragment", () => {
  it("ignores non-pairing hashes", () => {
    expect(parsePairingFragment("")).toEqual({ kind: "none" });
    expect(parsePairingFragment("#/")).toEqual({ kind: "none" });
    expect(parsePairingFragment("#/job/abc")).toEqual({ kind: "none" });
    expect(parsePairingFragment("#/pairing?o=1")).toEqual({ kind: "none" });
  });

  it("parses a valid offer", () => {
    const r = parsePairingFragment(link());
    expect(r.kind).toBe("offer");
    if (r.kind !== "offer") return;
    expect(r.offer.officeId).toBe("office-1");
    expect(r.offer.deviceId).toBe(dev);
    expect(r.offer.label).toBe("Work laptop");
    expect(r.offer.key.length).toBe(32);
    expect(Array.from(r.offer.key.slice(0, 3))).toEqual([0, 1, 2]);
  });

  it("defaults and sanitises the label", () => {
    const a = parsePairingFragment(link({ n: null }));
    expect(a.kind === "offer" && a.offer.label).toBe("My laptop");
    const b = parsePairingFragment(link({ n: "  A\u0000B\u202Ec  d  " }));
    expect(b.kind === "offer" && b.offer.label).toBe("ABc d");
    const c = parsePairingFragment(link({ n: "x".repeat(100) }));
    expect(c.kind === "offer" && c.offer.label.length).toBe(40);
    const d = parsePairingFragment(link({ n: "<img src=x onerror=1>" }));
    expect(d.kind === "offer" && d.offer.label).toBe("<img src=x onerror=1>");
  });

  it("rejects invalid fields", () => {
    const bad: Array<Record<string, string | null>> = [
      { o: "" },
      { o: "a".repeat(65) },
      { o: "has space" },
      { o: "bad/slash" },
      { o: null },
      { d: "short" },
      { d: dev + "A" },
      { d: "AAECAwQFBgcICQoLDA0OD!" },
      { d: null },
      { k: key.slice(0, 42) },
      { k: key + "A" },
      { k: "!" + key.slice(1) },
      { k: "" },
      { k: null },
    ];
    for (const over of bad) {
      expect(parsePairingFragment(link(over)).kind).toBe("invalid");
    }
    expect(parsePairingFragment("#/pair").kind).toBe("invalid");
  });

  it("rejects duplicated parameters", () => {
    expect(parsePairingFragment(link() + "&k=" + key).kind).toBe("invalid");
  });

  it("never echoes the key in an error", () => {
    const r = parsePairingFragment(link({ o: "bad id" }));
    expect(JSON.stringify(r)).not.toContain(key);
  });
});

describe("consumePairingFragment", () => {
  it("clears the fragment from the address bar and stores the offer once", () => {
    const calls: unknown[][] = [];
    const loc = { hash: link(), pathname: "/app", search: "?x=1" } as Location;
    const hist = { replaceState: (...a: unknown[]) => calls.push(a) } as unknown as History;
    expect(consumePairingFragment(loc, hist).kind).toBe("offer");
    expect(calls).toEqual([[null, "", "/app?x=1"]]);
    expect(takePendingPairing().kind).toBe("offer");
    expect(takePendingPairing().kind).toBe("none");
  });

  it("also clears the fragment for an invalid offer", () => {
    const calls: unknown[][] = [];
    const loc = { hash: "#/pair?o=%%", pathname: "/", search: "" } as Location;
    const hist = { replaceState: (...a: unknown[]) => calls.push(a) } as unknown as History;
    expect(consumePairingFragment(loc, hist).kind).toBe("invalid");
    expect(calls.length).toBe(1);
    expect(takePendingPairing().kind).toBe("invalid");
  });

  it("leaves normal routes alone", () => {
    const calls: unknown[][] = [];
    const loc = { hash: "#/job/x", pathname: "/", search: "" } as Location;
    const hist = { replaceState: (...a: unknown[]) => calls.push(a) } as unknown as History;
    expect(consumePairingFragment(loc, hist).kind).toBe("none");
    expect(calls.length).toBe(0);
  });
});
