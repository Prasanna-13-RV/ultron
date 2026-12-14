import { describe, expect, it } from "vitest";
import { buildAad, deriveKeys, importMasterKey, newId, open, type DerivedKeys } from "./crypto";
import {
  buildApprovalDocument,
  buildJobDocument,
  buildJobPayload,
  canApproveForJob,
  decodeEvent,
  isControlOp,
  parseApprovalRequest,
  resolveCommandInfo,
  resultFiles,
  parseJob,
  type ApprovalRequest,
} from "./jobs";
import { seal } from "./crypto";

const deviceId = newId();
const jobId = newId();
let keys: DerivedKeys;

async function setup() {
  keys = await deriveKeys(await importMasterKey(new Uint8Array(32).fill(7)));
}

const base = () => ({
  approvalId: newId(),
  tool: "file_controller",
  risk: "write",
  summary: "Move 12 files",
  details: "mv a b",
  expiresAt: 10_000_000,
});

describe("approval_request parsing (new fields + defaults)", () => {
  it("old payloads still parse and get the defaults", () => {
    const r = parseApprovalRequest(base());
    expect(r).toMatchObject({ type: "approve", scopes: ["once"], risk: "write" });
    expect(r?.grants).toBeUndefined();
    expect(r?.step).toBeUndefined();
  });

  it("reads type, scopes, step and ignores unknown fields", () => {
    const r = parseApprovalRequest({ ...base(), type: "approve", scopes: ["once", "job", "weird"], step: { n: 2, of: 5, title: "Copy" }, future: 1 });
    expect(r?.scopes).toEqual(["once", "job"]);
    expect(r?.step).toEqual({ n: 2, of: 5, title: "Copy" });
    expect(r).not.toHaveProperty("future");
  });

  it("drops a malformed step instead of failing the request", () => {
    expect(parseApprovalRequest({ ...base(), step: { n: "x" } })?.step).toBeUndefined();
    expect(parseApprovalRequest({ ...base(), step: { n: 3, of: 2 } })?.step).toEqual({ n: 3 });
  });

  it("parses a handoff and a workflow_start with grants", () => {
    expect(parseApprovalRequest({ ...base(), type: "handoff" })?.type).toBe("handoff");
    const r = parseApprovalRequest({
      ...base(),
      type: "workflow_start",
      grants: [{ tool: "web_session", actions: ["open", "read"], risk: "write", why: "Browse" }, { tool: "excel_writer", risk: "danger" }],
    });
    expect(r?.type).toBe("workflow_start");
    expect(r?.grants).toEqual([{ tool: "web_session", actions: ["open", "read"], risk: "write", why: "Browse" }, { tool: "excel_writer", risk: "danger" }]);
  });

  it("fails closed on an unknown type or an unreadable grant", () => {
    expect(parseApprovalRequest({ ...base(), type: "teleport" })).toBeNull();
    expect(parseApprovalRequest({ ...base(), type: "workflow_start", grants: [{ tool: "x", risk: "read" }] })).toBeNull();
    expect(parseApprovalRequest({ ...base(), type: "workflow_start", grants: "all" })).toBeNull();
    // grants of other types are ignored, not trusted
    expect(parseApprovalRequest({ ...base(), grants: [{ tool: "x", risk: "read" }] })?.grants).toBeUndefined();
  });

  it("decodes through the event pipeline", async () => {
    await setup();
    const payload = { ...base(), type: "handoff", scopes: ["once"] };
    const env = await seal(keys.l2c, payload, buildAad("l2c", deviceId, jobId, "event", "1"));
    const e = await decodeEvent({ id: "000001", data: { seq: 1, kind: "approval_request", at: 5, env } }, { deviceId, jobId, keys });
    expect(e.ok && e.kind === "approval_request" && e.request.type).toBe("handoff");
  });

  it("keeps result data as an object only", async () => {
    await setup();
    const ctx = { deviceId, jobId, keys };
    const mk = async (data: unknown) =>
      decodeEvent({ id: "000001", data: { seq: 1, kind: "result", at: 1, env: await seal(keys.l2c, { status: "done", text: "ok", data }, buildAad("l2c", deviceId, jobId, "event", "1")) } }, ctx);
    const good = await mk({ files: ["a.xlsx"] });
    expect(good.ok && good.kind === "result" && good.data).toEqual({ files: ["a.xlsx"] });
    for (const bad of ["str", [1], null, 5]) {
      const e = await mk(bad);
      expect(e.ok && e.kind === "result" && e.data).toBeUndefined();
    }
  });
});

describe("scope buttons", () => {
  const req = (over: Partial<ApprovalRequest>): ApprovalRequest => parseApprovalRequest({ ...base(), ...over }) as ApprovalRequest;

  it("offers 'Approve for this task' only for write-level approvals that list scope job", () => {
    expect(canApproveForJob(req({}))).toBe(false); // old laptop: no scopes
    expect(canApproveForJob(req({ scopes: ["once"] }))).toBe(false);
    expect(canApproveForJob(req({ scopes: ["once", "job"] }))).toBe(true);
  });

  it("never offers it for danger, handoff or workflow_start even if the laptop lists job", () => {
    expect(canApproveForJob(req({ risk: "danger", scopes: ["once", "job"] }))).toBe(false);
    expect(canApproveForJob(req({ type: "handoff", scopes: ["once", "job"] }))).toBe(false);
    expect(canApproveForJob(req({ type: "workflow_start", scopes: ["once", "job"], grants: [] }))).toBe(false);
  });
});

describe("approval response with scope", () => {
  it("keeps the old signature: no scope in the payload", async () => {
    await setup();
    const approvalId = newId();
    const doc = await buildApprovalDocument({ deviceId, jobId, approvalId, decision: "approve", keys, now: 9 });
    expect(Object.keys(doc).sort()).toEqual(["at", "deviceId", "env"]);
    expect(await open(keys.c2l, doc.env, buildAad("c2l", deviceId, jobId, "approval", approvalId))).toEqual({ decision: "approve", ts: 9 });
  });

  it("adds scope when chosen and rejects an invalid one", async () => {
    await setup();
    const approvalId = newId();
    const doc = await buildApprovalDocument({ deviceId, jobId, approvalId, decision: "approve", scope: "job", keys, now: 9 });
    expect(Object.keys(doc).sort()).toEqual(["at", "deviceId", "env"]);
    expect(await open(keys.c2l, doc.env, buildAad("c2l", deviceId, jobId, "approval", approvalId))).toEqual({ decision: "approve", ts: 9, scope: "job" });
    await expect(buildApprovalDocument({ deviceId, jobId, approvalId, decision: "approve", scope: "forever" as "job", keys })).rejects.toThrow();
  });
});

describe("control-op job payloads", () => {
  const RULE_KEYS = ["v", "deviceId", "origin", "state", "createdAt", "expiresAt", "env", "cancelRequested"];
  const def = { id: "weekly-report", name: "Weekly report", params: [], prompt: "do it", tools: ["web_search"], grants: [], mode: "auto", schedule: null };

  it("a plain run is exactly {text, ts, mode} (old laptops see nothing new)", () => {
    expect(buildJobPayload({ text: " hi ", mode: "auto", now: 5 })).toEqual({ text: "hi", ts: 5, mode: "auto" });
    expect(buildJobPayload({ text: "hi", mode: "auto", now: 5, op: "run" })).toEqual({ text: "hi", ts: 5, mode: "auto" });
  });

  it("workflow.list / snapshot / pause / resume carry only op", () => {
    for (const op of ["workflow.list", "snapshot", "pause", "resume"] as const) {
      expect(buildJobPayload({ text: op, mode: "auto", now: 1, op })).toEqual({ text: op, ts: 1, mode: "auto", op });
    }
  });

  it("workflow.run carries workflow {id, params}; delete carries the id", () => {
    expect(buildJobPayload({ text: "workflow: X", mode: "local", now: 1, op: "workflow.run", workflow: { id: "weekly-report", params: { a: "1" } } })).toEqual({
      text: "workflow: X",
      ts: 1,
      mode: "local",
      op: "workflow.run",
      workflow: { id: "weekly-report", params: { a: "1" } },
    });
    expect(buildJobPayload({ text: "workflow.delete: x", mode: "auto", now: 1, op: "workflow.delete", workflow: { id: "weekly-report", params: {} } }).workflow).toEqual({ id: "weekly-report", params: {} });
  });

  it("workflow.save carries the definition", () => {
    expect(buildJobPayload({ text: "workflow.save: weekly-report", mode: "auto", now: 1, op: "workflow.save", definition: def }).definition).toEqual(def);
  });

  it("rejects malformed control payloads", () => {
    expect(() => buildJobPayload({ text: "x", mode: "auto", now: 1, op: "workflow.run" })).toThrow();
    expect(() => buildJobPayload({ text: "x", mode: "auto", now: 1, op: "workflow.run", workflow: { id: "Bad Id", params: {} } })).toThrow();
    expect(() => buildJobPayload({ text: "x", mode: "auto", now: 1, op: "workflow.run", workflow: { id: "good-id", params: { a: 1 as unknown as string } } })).toThrow();
    expect(() => buildJobPayload({ text: "x", mode: "auto", now: 1, op: "workflow.save" })).toThrow();
    expect(() => buildJobPayload({ text: "x", mode: "auto", now: 1, op: "workflow.save", definition: { blob: "x".repeat(50_000) } })).toThrow();
    expect(() => buildJobPayload({ text: "x", mode: "auto", now: 1, op: "format-disk" as "run" })).toThrow();
  });

  it("the job document of a control op still has EXACTLY the fields the rules allow", async () => {
    await setup();
    const doc = await buildJobDocument({ deviceId, jobId, text: "workflow.list", mode: "auto", keys, now: 1_760_000_000_000, op: "workflow.list" });
    expect(Object.keys(doc).sort()).toEqual([...RULE_KEYS].sort());
    expect(doc).toMatchObject({ v: 1, origin: "pwa", state: "queued", cancelRequested: false });
    expect(Object.keys(doc.env).sort()).toEqual(["c", "n", "v"]);
    expect(doc.env.c.length).toBeLessThanOrEqual(90000);
    const plain = await open(keys.c2l, doc.env, buildAad("c2l", deviceId, jobId, "job"));
    expect(plain).toEqual({ text: "workflow.list", ts: 1_760_000_000_000, mode: "auto", op: "workflow.list" });
    // a big (but allowed) definition still fits the envelope limit the rules enforce
    const big = await buildJobDocument({ deviceId, jobId: newId(), text: "workflow.save: x", mode: "auto", keys, op: "workflow.save", definition: { ...def, prompt: "p".repeat(40_000) } });
    expect(big.env.c.length).toBeLessThanOrEqual(90000);
  });

  it("knows which ops are control ops", () => {
    expect(["workflow.list", "workflow.save", "workflow.delete", "snapshot", "pause", "resume"].every(isControlOp)).toBe(true);
    expect(isControlOp("run")).toBe(false);
    expect(isControlOp("workflow.run")).toBe(false);
    expect(isControlOp(undefined)).toBe(false);
  });
});

describe("command info", () => {
  it("returns the op from remembered commands (old ones = run) and from our own envelope", async () => {
    await setup();
    const doc = await buildJobDocument({ deviceId, jobId, text: "snapshot", mode: "auto", keys, op: "snapshot" });
    const job = parseJob(jobId, { ...doc });
    expect(await resolveCommandInfo(job, { text: "old" }, deviceId, keys)).toEqual({ text: "old", op: "run" });
    expect(await resolveCommandInfo(job, { text: "x", op: "pause" }, deviceId, keys)).toEqual({ text: "x", op: "pause" });
    expect(await resolveCommandInfo(job, undefined, deviceId, keys)).toEqual({ text: "snapshot", op: "snapshot" });
    expect(await resolveCommandInfo({ ...job, deviceId: newId() }, undefined, deviceId, keys)).toBeNull();
  });

  it("lists result files defensively", () => {
    expect(resultFiles({ files: ["a.txt", "", 5, "b.txt"] })).toEqual(["a.txt", "b.txt"]);
    expect(resultFiles({ files: "a.txt" })).toEqual([]);
    expect(resultFiles(undefined)).toEqual([]);
    expect(resultFiles({ files: Array.from({ length: 80 }, (_, i) => `f${i}`) }).length).toBe(50);
  });
});
