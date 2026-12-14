import { describe, expect, it } from "vitest";
import { buildAad, deriveKeys, importMasterKey, newId, open, seal, b64uDecode, b64uEncode, type DerivedKeys } from "./crypto";
import {
  buildApprovalDocument,
  buildJobDocument,
  decodeEvent,
  decodeEvents,
  decodeResponse,
  formatCountdown,
  JOB_TTL_MS,
  JobInputError,
  parseJob,
  resolveCommandText,
  selectApproval,
  validateCommandText,
  type ApprovalRequest,
  type DecodedEvent,
  type RawEvent,
} from "./jobs";

const deviceId = newId();
const jobId = newId();
let keys: DerivedKeys;
let otherKeys: DerivedKeys;

async function setup() {
  keys = await deriveKeys(await importMasterKey(new Uint8Array(32).fill(7)));
  otherKeys = await deriveKeys(await importMasterKey(new Uint8Array(32).fill(8)));
}

const ctx = () => ({ deviceId, jobId, keys });

async function rawEvent(seq: number, kind: string, payload: Record<string, unknown>, over: Partial<{ id: string; k: DerivedKeys; seqField: number }> = {}): Promise<RawEvent> {
  const env = await seal((over.k ?? keys).l2c, payload, buildAad("l2c", deviceId, jobId, "event", String(seq)));
  return { id: over.id ?? String(seq).padStart(6, "0"), data: { seq: over.seqField ?? seq, kind, deviceId, at: 1000 + seq, env } };
}

const request = (over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  approvalId: newId(),
  tool: "file_controller",
  risk: "write",
  summary: "Move 12 files",
  details: "mv a b",
  expiresAt: 10_000_000,
  type: "approve",
  scopes: ["once"],
  ...over,
});

describe("job document", () => {
  // Mirrors `allow create` on jobs/{jobId} in protocol/firestore.rules.
  const RULE_KEYS = ["v", "deviceId", "origin", "state", "createdAt", "expiresAt", "env", "cancelRequested"];

  it("has exactly the fields the rules allow, with the required values", async () => {
    await setup();
    const now = 1_760_000_000_000;
    const doc = await buildJobDocument({ deviceId, jobId, text: "organise Downloads", mode: "auto", keys, now });
    expect(Object.keys(doc).sort()).toEqual([...RULE_KEYS].sort());
    expect(doc.v).toBe(1);
    expect(doc.origin).toBe("pwa");
    expect(doc.state).toBe("queued");
    expect(doc.cancelRequested).toBe(false);
    expect(doc.deviceId).toBe(deviceId);
    expect(doc.createdAt).toBe(now);
    expect(doc.expiresAt).toBe(now + JOB_TTL_MS);
    expect(doc.expiresAt).toBeLessThanOrEqual(doc.createdAt + 86_400_000);
    // isEnv(): keys only v/n/c, v == 1, n.size()==16, 22 <= c.size() <= 90000
    expect(Object.keys(doc.env).sort()).toEqual(["c", "n", "v"]);
    expect(doc.env.v).toBe(1);
    expect(doc.env.n.length).toBe(16);
    expect(doc.env.c.length).toBeGreaterThanOrEqual(22);
    expect(doc.env.c.length).toBeLessThanOrEqual(90000);
    expect(JSON.stringify(doc)).not.toContain("organise");
  });

  it("encrypts {text, ts, mode} with c2l and the job AAD", async () => {
    await setup();
    const doc = await buildJobDocument({ deviceId, jobId, text: "  hello  ", mode: "local", keys, now: 5 });
    const plain = await open(keys.c2l, doc.env, buildAad("c2l", deviceId, jobId, "job"));
    expect(plain).toEqual({ text: "hello", ts: 5, mode: "local" });
    await expect(open(keys.c2l, doc.env, buildAad("c2l", deviceId, newId(), "job"))).rejects.toThrow();
  });

  it("validates the command text", async () => {
    await setup();
    expect(() => validateCommandText("   ")).toThrow(JobInputError);
    expect(() => validateCommandText("x".repeat(4001))).toThrow(JobInputError);
    expect(validateCommandText("x".repeat(4000)).length).toBe(4000);
    await expect(buildJobDocument({ deviceId, jobId, text: "", mode: "auto", keys })).rejects.toThrow(JobInputError);
    await expect(buildJobDocument({ deviceId, jobId, text: "hi", mode: "cloud" as "auto", keys })).rejects.toThrow(JobInputError);
  });

  it("job ids are 128-bit base64url", () => {
    expect(b64uDecode(jobId).length).toBe(16);
  });
});

describe("approval response", () => {
  it("has exactly {deviceId, at, env} and decrypts to {decision, ts}", async () => {
    await setup();
    const approvalId = newId();
    const doc = await buildApprovalDocument({ deviceId, jobId, approvalId, decision: "approve", keys, now: 42 });
    expect(Object.keys(doc).sort()).toEqual(["at", "deviceId", "env"]);
    expect(doc.at).toBe(42);
    expect(doc.env.n.length).toBe(16);
    const plain = await open(keys.c2l, doc.env, buildAad("c2l", deviceId, jobId, "approval", approvalId));
    expect(plain).toEqual({ decision: "approve", ts: 42 });
    expect(await decodeResponse(approvalId, doc.env, ctx())).toBe("approve");
  });

  it("cannot be replayed onto another approval or job", async () => {
    await setup();
    const approvalId = newId();
    const doc = await buildApprovalDocument({ deviceId, jobId, approvalId, decision: "deny", keys });
    expect(await decodeResponse(newId(), doc.env, ctx())).toBe("unknown");
    expect(await decodeResponse(approvalId, doc.env, { deviceId, jobId: newId(), keys })).toBe("unknown");
  });

  it("rejects bad input", async () => {
    await setup();
    await expect(buildApprovalDocument({ deviceId, jobId, approvalId: "x", decision: "approve", keys })).rejects.toThrow(JobInputError);
    await expect(buildApprovalDocument({ deviceId, jobId, approvalId: newId(), decision: "yes" as "approve", keys })).rejects.toThrow(JobInputError);
  });
});

describe("event decryption", () => {
  it("decodes every event kind", async () => {
    await setup();
    const req = request();
    const evs = await decodeEvents(
      [
        await rawEvent(4, "error", { text: "boom" }),
        await rawEvent(1, "progress", { text: "Listing…" }),
        await rawEvent(2, "tool", { text: "ls" }),
        await rawEvent(3, "approval_request", { ...req }),
        await rawEvent(5, "result", { status: "done", text: "line1\nline2" }),
      ],
      ctx(),
    );
    expect(evs.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(evs.every((e) => e.ok)).toBe(true);
    const approval = evs[2] as Extract<DecodedEvent, { kind: "approval_request" }>;
    expect(approval.request).toEqual(req);
    const result = evs[4] as Extract<DecodedEvent, { kind: "result" }>;
    expect(result.status).toBe("done");
    expect(result.text).toBe("line1\nline2");
  });

  it("marks undecryptable events as not ok instead of dropping or showing them", async () => {
    await setup();
    const good = await rawEvent(1, "progress", { text: "ok" });
    const wrongKey = await rawEvent(2, "progress", { text: "secret-injected" }, { k: otherKeys });
    const tampered = await rawEvent(3, "progress", { text: "tamper" });
    const env = tampered.data.env as { c: string };
    const ct = b64uDecode(env.c);
    ct[0] = (ct[0] ?? 0) ^ 1;
    env.c = b64uEncode(ct);
    const evs = await decodeEvents([good, wrongKey, tampered], ctx());
    expect(evs.length).toBe(3);
    expect(evs.map((e) => e.ok)).toEqual([true, false, false]);
    expect(JSON.stringify(evs)).not.toContain("secret-injected");
    expect(JSON.stringify(evs)).not.toContain("tamper");
  });

  it("fails events moved between sequence numbers, jobs, or with a bad doc id", async () => {
    await setup();
    const e = await rawEvent(1, "progress", { text: "x" });
    expect((await decodeEvent({ ...e, id: "000002", data: { ...e.data, seq: 2 } }, ctx())).ok).toBe(false);
    expect((await decodeEvent({ ...e, id: "000002" }, ctx())).ok).toBe(false);
    expect((await decodeEvent(e, { deviceId, jobId: newId(), keys })).ok).toBe(false);
    expect((await decodeEvent(e, { deviceId: newId(), jobId, keys })).ok).toBe(false);
    expect((await decodeEvent({ id: "1", data: e.data }, ctx())).ok).toBe(false);
    expect((await decodeEvent({ id: e.id, data: { ...e.data, seq: "1" } }, ctx())).ok).toBe(false);
    expect((await decodeEvent({ id: e.id, data: { ...e.data, env: null } }, ctx())).ok).toBe(false);
  });

  it("fails events whose plaintext shape does not match their kind", async () => {
    await setup();
    expect((await decodeEvent(await rawEvent(1, "result", { text: "x" }), ctx())).ok).toBe(false);
    expect((await decodeEvent(await rawEvent(1, "result", { text: "x", status: "weird" }), ctx())).ok).toBe(false);
    expect((await decodeEvent(await rawEvent(1, "progress", { text: 5 }), ctx())).ok).toBe(false);
    expect((await decodeEvent(await rawEvent(1, "approval_request", { approvalId: "short" }), ctx())).ok).toBe(false);
    expect((await decodeEvent(await rawEvent(1, "approval_request", { ...request(), risk: "read" }), ctx())).ok).toBe(false);
    expect((await decodeEvent(await rawEvent(1, "bogus", { text: "x" }), ctx())).ok).toBe(false);
  });

  it("keeps html as inert text (rendering escapes it)", async () => {
    await setup();
    const e = await decodeEvent(await rawEvent(1, "result", { status: "done", text: "<img src=x onerror=alert(1)>" }), ctx());
    expect(e.ok && e.kind === "result" && e.text).toBe("<img src=x onerror=alert(1)>");
  });
});

describe("selectApproval", () => {
  const ev = (seq: number, r: ApprovalRequest): DecodedEvent => ({ ok: true, id: String(seq).padStart(6, "0"), seq, at: 0, kind: "approval_request", request: r });
  const none = new Map();

  it("is pending while awaiting approval, unexpired and unanswered", () => {
    const r = request();
    expect(selectApproval([ev(1, r)], none, "awaiting_approval", r.expiresAt - 1)).toMatchObject({ phase: "pending" });
  });

  it("shows only the newest request", () => {
    const a = request({ summary: "old" });
    const b = request({ summary: "new" });
    const v = selectApproval([ev(2, b), ev(1, a)], none, "awaiting_approval", 0);
    expect(v?.request.summary).toBe("new");
    // newest answered => do not fall back to the older unanswered one
    const answered = new Map([[b.approvalId, "deny" as const]]);
    expect(selectApproval([ev(1, a), ev(2, b)], answered, "awaiting_approval", 0)?.phase).toBe("answered");
  });

  it("is expired at/after expiresAt while the job is still active", () => {
    const r = request();
    expect(selectApproval([ev(1, r)], none, "awaiting_approval", r.expiresAt)?.phase).toBe("expired");
    expect(selectApproval([ev(1, r)], none, "running", r.expiresAt + 5)?.phase).toBe("expired");
  });

  it("is answered once we have a response", () => {
    const r = request();
    const v = selectApproval([ev(1, r)], new Map([[r.approvalId, "approve" as const]]), "awaiting_approval", 0);
    expect(v).toMatchObject({ phase: "answered", decision: "approve" });
  });

  it("is hidden when the job finished or the request is not actionable", () => {
    const r = request();
    expect(selectApproval([ev(1, r)], none, "done", 0)).toBeNull();
    expect(selectApproval([ev(1, r)], none, "running", 0)).toBeNull();
    expect(selectApproval([], none, "awaiting_approval", 0)).toBeNull();
    expect(selectApproval([{ ok: false, id: "000001", seq: 1, at: 0 }], none, "awaiting_approval", 0)).toBeNull();
  });
});

describe("job list helpers", () => {
  it("parses job documents defensively", () => {
    expect(parseJob("j", { state: "running", createdAt: 5, deviceId: "d", cancelRequested: true, errorCode: "bad_auth" })).toMatchObject({
      state: "running",
      createdAt: 5,
      cancelRequested: true,
      errorCode: "bad_auth",
    });
    expect(parseJob("j", { state: "weird" }).state).toBe("unknown");
    expect(parseJob("j", {}).createdAt).toBe(0);
  });

  it("resolves command text: remembered, own envelope, or another device", async () => {
    await setup();
    const doc = await buildJobDocument({ deviceId, jobId, text: "from env", mode: "auto", keys });
    const job = parseJob(jobId, { ...doc });
    expect(await resolveCommandText(job, { text: "remembered" }, deviceId, keys)).toBe("remembered");
    expect(await resolveCommandText(job, undefined, deviceId, keys)).toBe("from env");
    expect(await resolveCommandText({ ...job, deviceId: newId() }, undefined, deviceId, keys)).toBeNull();
    expect(await resolveCommandText({ ...job, env: { v: 1, n: "x", c: "y" } }, undefined, deviceId, keys)).toBeNull();
  });

  it("formats the countdown", () => {
    expect(formatCountdown(299_100)).toBe("5:00");
    expect(formatCountdown(61_000)).toBe("1:01");
    expect(formatCountdown(-5)).toBe("0:00");
  });
});
