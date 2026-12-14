/**
 * End-to-end: the REAL phone crypto (pwa/src/lib) -> job bus -> REAL bridge -> REAL Python core
 * (real actions, scripted model) and back. Only Firestore is replaced (MemoryBus) and the language model is scripted.
 * Needs the Python venv in ../agent/.venv.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Bridge } from "../src/bridge.js";
import { CoreLink, readLinkFile } from "../src/coreLink.js";
import { Heartbeat } from "../src/heartbeat.js";
import { silentLogger } from "../src/logger.js";
import { MemoryBus } from "../src/memoryBus.js";
import { buildApprovalDocument, buildJobDocument, decodeEvent, newJobId, type DecodedEvent } from "../../pwa/src/lib/jobs.js";
import { b64uEncode, deriveKeys, importMasterKey, newId } from "../../pwa/src/lib/crypto.js";
import { sleep, waitFor } from "./helpers.js";

const here = dirname(fileURLToPath(import.meta.url));
const agentDir = resolve(here, "..", "..", "agent");
const python = join(agentDir, ".venv", "Scripts", "python.exe");

let home: string, work: string, proc: ChildProcess, bridge: Bridge, bus: MemoryBus;
let deviceId: string, keys: Awaited<ReturnType<typeof deriveKeys>>;
let coreOutput = "";
const fileA = () => join(work, "approve-me.txt");
const fileB = () => join(work, "deny-me.txt");

async function events(jobId: string): Promise<DecodedEvent[]> {
  const out: DecodedEvent[] = [];
  for (const e of bus.events.get(jobId) ?? []) {
    out.push(await decodeEvent({ id: String(e.seq).padStart(6, "0"), data: { seq: e.seq, kind: e.kind, at: 0, env: e.env } }, { deviceId, jobId, keys }));
  }
  return out;
}

async function sendJob(text: string, opts: { wrongKey?: boolean } = {}): Promise<string> {
  const jobId = newJobId();
  const k = opts.wrongKey ? await deriveKeys(await importMasterKey(crypto.getRandomValues(new Uint8Array(32))), { extractable: false }) : keys;
  const doc = await buildJobDocument({ deviceId, jobId, text, mode: "auto", keys: k });
  bus.submit({ id: jobId, deviceId, state: "queued", createdAt: doc.createdAt, expiresAt: doc.expiresAt, env: doc.env, cancelRequested: false });
  return jobId;
}

const result = async (jobId: string) => (await events(jobId)).find((e) => e.ok && e.kind === "result");
const approvalRequest = async (jobId: string) => (await events(jobId)).find((e) => e.ok && e.kind === "approval_request");
async function eventually<T>(fn: () => Promise<T | undefined | false>, timeout = 60_000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out. Core output:\n${coreOutput.slice(-1500)}`);
    await sleep(100);
  }
}

beforeAll(async () => {
  if (!existsSync(python)) throw new Error(`Python venv not found at ${python}`);
  home = mkdtempSync(join(tmpdir(), "ultron-e2e-home-"));
  work = mkdtempSync(join(tmpdir(), "ultron-e2e-work-"));
  mkdirSync(join(work, "docs"));
  writeFileSync(fileA(), "approve me");
  writeFileSync(fileB(), "deny me");

  // pair a device by writing the registry the way the core would (key stored with the 'raw' scheme)
  const master = crypto.getRandomValues(new Uint8Array(32));
  deviceId = newId();
  keys = await deriveKeys(await importMasterKey(master), { extractable: false });
  const now = Date.now() / 1000;
  writeFileSync(join(home, "devices.json"), JSON.stringify({ devices: { [deviceId]: { label: "E2E phone", key: "raw:" + b64uEncode(master), status: "pending", created: now, expires: now + 600 } } }));

  const script = [
    { text: "Listing the folder.", calls: [{ name: "file_controller", args: { action: "list", path: work } }] },
    { text: "The folder holds a docs folder and two text files.", calls: [] },
    { text: "Deleting the file.", calls: [{ name: "file_controller", args: { action: "delete", path: fileA() } }] },
    { text: "Deleted approve-me.txt.", calls: [] },
    { text: "Deleting the file.", calls: [{ name: "file_controller", args: { action: "delete", path: fileB() } }] },
    { text: "I did not delete deny-me.txt because you denied it.", calls: [] },
  ];
  const scriptFile = join(home, "script.json");
  writeFileSync(scriptFile, JSON.stringify(script));

  proc = spawn(python, ["-m", "ultron_agent", "serve"], {
    cwd: agentDir,
    env: { ...process.env, ULTRON_HOME: home, ULTRON_SCRIPTED_MODEL: scriptFile, QT_QPA_PLATFORM: "offscreen", PYTHONIOENCODING: "utf-8" },
  });
  proc.stdout?.on("data", (d) => (coreOutput += d));
  proc.stderr?.on("data", (d) => (coreOutput += d));
  await waitFor(() => existsSync(join(home, "link.json")), 90_000);

  bus = new MemoryBus();
  const link = new CoreLink(() => readLinkFile(home), "e2e", silentLogger, { min: 100, max: 500 });
  const heartbeat = new Heartbeat(async () => {}, "e2e", { intervalMs: 60_000, minGapMs: 50 });
  bridge = new Bridge({ bus, link, heartbeat, log: silentLogger });
  await bridge.start();
  await waitFor(() => link.ready, 60_000);
}, 150_000);

afterAll(async () => {
  await bridge?.stop();
  proc?.kill();
  await sleep(300);
});

describe("phone -> bridge -> core -> phone", () => {
  it("runs a read-only task with no approval and returns an encrypted result", async () => {
    const job = await sendJob("what is in my work folder?");
    const res = await eventually(() => result(job));
    expect(res).toMatchObject({ ok: true, kind: "result", status: "done", text: "The folder holds a docs folder and two text files." });
    expect(await approvalRequest(job)).toBeUndefined();
    expect(bus.state(job)?.state).toBe("done");
    const kinds = (await events(job)).map((e) => (e.ok ? e.kind : "UNVERIFIED"));
    expect(kinds).not.toContain("UNVERIFIED");
    expect(kinds).toContain("tool");
  }, 90_000);

  it("holds a delete until the phone approves, then really deletes the file", async () => {
    const job = await sendJob("delete approve-me.txt");
    const req = await eventually(() => approvalRequest(job));
    if (!req || !req.ok || req.kind !== "approval_request") throw new Error("no approval request");
    expect(req.request.risk).toBe("danger");
    expect(req.request.summary).toContain("delete");
    expect(bus.state(job)?.state).toBe("awaiting_approval");
    expect(existsSync(fileA())).toBe(true); // nothing has happened yet

    const doc = await buildApprovalDocument({ deviceId, jobId: job, approvalId: req.request.approvalId, decision: "approve", keys });
    bus.respond(job, { approvalId: req.request.approvalId, deviceId, env: doc.env });
    const res = await eventually(() => result(job));
    expect(res).toMatchObject({ kind: "result", status: "done" });
    expect(existsSync(fileA())).toBe(false);
  }, 90_000);

  it("never deletes when the phone denies", async () => {
    const job = await sendJob("delete deny-me.txt");
    const req = await eventually(() => approvalRequest(job));
    if (!req || !req.ok || req.kind !== "approval_request") throw new Error("no approval request");
    const doc = await buildApprovalDocument({ deviceId, jobId: job, approvalId: req.request.approvalId, decision: "deny", keys });
    bus.respond(job, { approvalId: req.request.approvalId, deviceId, env: doc.env });
    const res = await eventually(() => result(job));
    expect(res).toMatchObject({ kind: "result", status: "done" });
    expect(existsSync(fileB())).toBe(true);
    expect(readdirSync(work)).toContain("deny-me.txt");
  }, 90_000);

  it("rejects a command sealed with the wrong key and runs nothing", async () => {
    const job = await sendJob("format the disk", { wrongKey: true });
    await eventually(async () => bus.state(job)?.state === "rejected");
    expect(bus.state(job)?.errorCode).toBe("bad_auth");
    expect(bus.events.get(job) ?? []).toHaveLength(0);
  }, 60_000);
});
