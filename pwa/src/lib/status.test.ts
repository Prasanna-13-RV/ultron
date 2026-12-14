import { describe, expect, it } from "vitest";
import { computeLaptopStatus, parseStatus, type RawStatus } from "./status";

const NOW = 1_000_000;
const st = (over: Partial<RawStatus> = {}): RawStatus => ({ heartbeatAt: NOW - 1000, state: "idle", coreConnected: true, queueDepth: 0, ...over });

describe("computeLaptopStatus", () => {
  it("is unknown until the first snapshot", () => {
    expect(computeLaptopStatus(undefined, NOW).kind).toBe("unknown");
  });

  it("is online/idle for a fresh heartbeat", () => {
    expect(computeLaptopStatus(st(), NOW)).toMatchObject({ kind: "online", activity: "idle" });
  });

  it("is online/busy when busy", () => {
    expect(computeLaptopStatus(st({ state: "busy" }), NOW)).toMatchObject({ kind: "online", activity: "busy" });
  });

  it("goes offline at 45 s and stays online just under it", () => {
    expect(computeLaptopStatus(st({ heartbeatAt: NOW - 44_999 }), NOW).kind).toBe("online");
    const off = computeLaptopStatus(st({ heartbeatAt: NOW - 45_000 }), NOW);
    expect(off.kind).toBe("offline");
    expect(off.label).toBe("offline — jobs will wait");
  });

  it("recomputes as time passes with no new data", () => {
    const s = st();
    expect(computeLaptopStatus(s, NOW).kind).toBe("online");
    expect(computeLaptopStatus(s, NOW + 60_000).kind).toBe("offline");
  });

  it("is offline when there is no status document or no heartbeat", () => {
    expect(computeLaptopStatus(null, NOW).kind).toBe("offline");
    expect(computeLaptopStatus(st({ heartbeatAt: null }), NOW).kind).toBe("offline");
  });

  it("reports core not connected only while the bridge is alive", () => {
    expect(computeLaptopStatus(st({ coreConnected: false }), NOW)).toMatchObject({ kind: "core_down", label: "core not connected" });
    expect(computeLaptopStatus(st({ coreConnected: false, heartbeatAt: NOW - 60_000 }), NOW).kind).toBe("offline");
  });

  it("treats a heartbeat slightly in the future (phone clock behind) as fresh", () => {
    expect(computeLaptopStatus(st({ heartbeatAt: NOW + 5000 }), NOW).kind).toBe("online");
  });
});

describe("parseStatus", () => {
  const toMs = (v: unknown) => (typeof v === "number" ? v : null);
  it("normalises documents", () => {
    expect(parseStatus({ heartbeatAt: 5, state: "busy", coreConnected: true, queueDepth: 2 }, toMs)).toEqual({
      heartbeatAt: 5,
      state: "busy",
      coreConnected: true,
      queueDepth: 2,
    });
    expect(parseStatus({}, toMs)).toEqual({ heartbeatAt: null, state: "", coreConnected: null, queueDepth: null });
    expect(parseStatus(undefined, toMs)).toBeNull();
  });
});
