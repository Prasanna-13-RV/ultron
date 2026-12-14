import { describe, expect, it, beforeEach } from "vitest";
import {
  cacheClear,
  cacheGet,
  cacheSet,
  controlDelete,
  controlList,
  controlPause,
  controlResume,
  controlRun,
  controlSave,
  controlSnapshot,
  controlTimeoutMs,
  interpretControl,
  isLegacyLaptop,
  LEGACY_MEMORY_MS,
  markLegacyLaptop,
  parseSnapshot,
  type ControlObservation,
} from "./control";
import { buildJobPayload } from "./jobs";
import { parseWorkflow, type WorkflowDef } from "./workflows";

const obs = (over: Partial<ControlObservation> = {}): ControlObservation => ({ jobState: "running", errorCode: null, result: null, ...over });

describe("control request shapes", () => {
  const payload = (r: ReturnType<typeof controlList>) => buildJobPayload({ ...r, now: 7 });

  it("matches the contract for the simple ops", () => {
    expect(payload(controlList())).toEqual({ text: "workflow.list", ts: 7, mode: "auto", op: "workflow.list" });
    expect(payload(controlSnapshot())).toEqual({ text: "snapshot", ts: 7, mode: "auto", op: "snapshot" });
    expect(payload(controlPause()).op).toBe("pause");
    expect(payload(controlResume()).op).toBe("resume");
  });

  it("workflow.run sends the id and string params and uses the workflow's mode", () => {
    const def = parseWorkflow({ id: "weekly-report", name: "Weekly", mode: "local", params: [{ key: "n", label: "N", type: "number" }] }) as WorkflowDef;
    expect(payload(controlRun(def, { n: " 4 " }))).toEqual({
      text: "workflow: Weekly",
      ts: 7,
      mode: "local",
      op: "workflow.run",
      workflow: { id: "weekly-report", params: { n: "4" } },
    });
  });

  it("workflow.save sends the definition, workflow.delete the id", () => {
    const definition = { id: "abc-def", name: "X" };
    expect(payload(controlSave(definition))).toMatchObject({ op: "workflow.save", definition, text: "workflow.save: abc-def" });
    expect(payload(controlDelete("abc-def"))).toMatchObject({ op: "workflow.delete", workflow: { id: "abc-def", params: {} } });
  });

  it("waits longer for ops that need the user's own approval", () => {
    expect(controlTimeoutMs("workflow.list")).toBe(60_000);
    expect(controlTimeoutMs("workflow.save")).toBeGreaterThan(controlTimeoutMs("snapshot"));
    expect(controlTimeoutMs("workflow.delete")).toBeGreaterThan(60_000);
  });
});

describe("interpreting the laptop's answer (including old laptops)", () => {
  it("keeps waiting while nothing decisive happened", () => {
    for (const jobState of ["queued", "claimed", "running", "awaiting_approval", "done"] as const) {
      expect(interpretControl("workflow.list", obs({ jobState }))).toBeNull();
    }
  });

  it("a result with data is the answer", () => {
    expect(interpretControl("workflow.list", obs({ result: { status: "done", text: "2 workflows", data: { workflows: [] } } }))).toEqual({
      kind: "ok",
      text: "2 workflows",
      data: { workflows: [] },
    });
  });

  it("a prose answer with no data means an old laptop ran the label as a prompt", () => {
    for (const op of ["workflow.list", "snapshot", "pause", "resume", "workflow.save", "workflow.delete"] as const) {
      expect(interpretControl(op, obs({ result: { status: "done", text: "I do not know what that is" } }))).toEqual({ kind: "update_laptop" });
    }
  });

  it("a rejected job means update the laptop", () => {
    expect(interpretControl("workflow.list", obs({ jobState: "rejected", errorCode: "bad_request" }))).toEqual({ kind: "update_laptop", detail: "bad_request" });
    expect(interpretControl("snapshot", obs({ jobState: "failed" }))).toEqual({ kind: "update_laptop", detail: undefined });
    expect(interpretControl("pause", obs({ result: { status: "failed", text: "unknown op" } }))).toEqual({ kind: "update_laptop", detail: "unknown op" });
  });

  it("save/delete failures show the laptop's own error text", () => {
    expect(interpretControl("workflow.save", obs({ result: { status: "failed", text: "Unknown tool: nuke" } }))).toEqual({ kind: "error", message: "Unknown tool: nuke" });
    expect(interpretControl("workflow.delete", obs({ result: { status: "cancelled", text: "Denied." } }))).toEqual({ kind: "error", message: "Denied." });
    expect(interpretControl("workflow.save", obs({ result: { status: "failed", text: " " } }))).toMatchObject({ kind: "error" });
    expect(interpretControl("workflow.save", obs({ jobState: "failed" }))).toMatchObject({ kind: "error" });
  });

  it("expired and cancelled jobs are errors, not 'update'", () => {
    expect(interpretControl("workflow.list", obs({ jobState: "expired" }))).toMatchObject({ kind: "error" });
    expect(interpretControl("workflow.list", obs({ jobState: "cancelled" }))).toMatchObject({ kind: "error" });
  });
});

describe("snapshot", () => {
  it("parses the contract shape", () => {
    expect(
      parseSnapshot({ version: "0.2.0", paused: true, voice: { enabled: true, engine: "sapi" }, models: { cloud: true, local: false, copilot: true }, pending: [], jobs: [] }, 5),
    ).toEqual({ version: "0.2.0", paused: true, voice: { enabled: true, engine: "sapi" }, models: { cloud: true, local: false, copilot: true }, fetchedAt: 5 });
  });

  it("unknown or malformed parts become null instead of guesses", () => {
    expect(parseSnapshot({ paused: "yes", voice: "on", models: [] }, 1)).toEqual({ version: null, paused: null, voice: null, models: null, fetchedAt: 1 });
    expect(parseSnapshot(null, 1).paused).toBeNull();
  });
});

describe("short-lived cache and old-laptop memory", () => {
  beforeEach(() => cacheClear());

  it("expires entries", () => {
    cacheSet("k", { a: 1 }, 1000);
    expect(cacheGet("k", 500, 1400)).toEqual({ a: 1 });
    expect(cacheGet("k", 500, 1500)).toBeUndefined();
    cacheClear("k");
    expect(cacheGet("k", 500, 1001)).toBeUndefined();
  });

  it("remembers an old laptop for a while so tabs do not keep sending prompts to it", () => {
    expect(isLegacyLaptop(1)).toBe(false);
    markLegacyLaptop(1000);
    expect(isLegacyLaptop(1000 + LEGACY_MEMORY_MS - 1)).toBe(true);
    expect(isLegacyLaptop(1000 + LEGACY_MEMORY_MS)).toBe(false);
    markLegacyLaptop(5000);
    cacheClear();
    expect(isLegacyLaptop(5001)).toBe(false);
  });
});
