/**
 * Everything together, on the Firebase emulators with the REAL security rules:
 *   phone (real WebCrypto code + owner Firebase login) -> Firestore -> real FirestoreBus + Bridge -> real Python core
 *   (real actions, scripted model) -> and back.
 * Run with: npm run test:emulator
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { initializeApp } from "firebase/app";
import { connectAuthEmulator, getAuth, signInWithEmailAndPassword } from "firebase/auth";
import { collection, connectFirestoreEmulator, doc, getDoc, getDocs, initializeFirestore, orderBy, query, setDoc, updateDoc, type Firestore } from "firebase/firestore";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import type { Config } from "../../src/config.js";
import { CoreLink, readLinkFile } from "../../src/coreLink.js";
import { FirestoreBus } from "../../src/firestoreBus.js";
import { Heartbeat } from "../../src/heartbeat.js";
import { silentLogger } from "../../src/logger.js";
import { buildApprovalDocument, buildJobDocument, decodeEvent, newJobId, type DecodedEvent } from "../../../pwa/src/lib/jobs.js";
import { b64uEncode, deriveKeys, importMasterKey, newId } from "../../../pwa/src/lib/crypto.js";
import { sleep, waitFor } from "../helpers.js";

const PROJECT = "ultron-test";
const OFFICE = "office-full";
const FS = process.env.FIRESTORE_EMULATOR_HOST ?? "127.0.0.1:8080";
const AUTH = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? "127.0.0.1:9099";
const here = dirname(fileURLToPath(import.meta.url));
const agentDir = resolve(here, "..", "..", "..", "agent");
const python = join(agentDir, ".venv", "Scripts", "python.exe");

let home: string, work: string, proc: ChildProcess, bridge: Bridge, bus: FirestoreBus, ownerDb: Firestore;
let deviceId: string, keys: Awaited<ReturnType<typeof deriveKeys>>, coreOut = "";
const f = (n: string) => join(work, n);
const jobRef = (id: string) => doc(ownerDb, "offices", OFFICE, "jobs", id);

async function signUp(email: string, password: string): Promise<string> {
  const res = await fetch(`http://${AUTH}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  return ((await res.json()) as { localId: string }).localId;
}

async function submit(text: string, over: { wrongKey?: boolean; expiresInMs?: number; id?: string } = {}) {
  const jobId = over.id ?? newJobId();
  const k = over.wrongKey ? await deriveKeys(await importMasterKey(crypto.getRandomValues(new Uint8Array(32))), { extractable: false }) : keys;
  const d = await buildJobDocument({ deviceId, jobId, text, mode: "auto", keys: k });
  if (over.expiresInMs !== undefined) d.expiresAt = Date.now() + over.expiresInMs;
  await setDoc(jobRef(jobId), d);
  return jobId;
}

async function events(jobId: string): Promise<DecodedEvent[]> {
  const snap = await getDocs(query(collection(jobRef(jobId), "events"), orderBy("seq")));
  return Promise.all(snap.docs.map((d) => decodeEvent({ id: d.id, data: d.data() }, { deviceId, jobId, keys })));
}
const state = async (id: string) => (await getDoc(jobRef(id))).data()?.state as string | undefined;
async function until<T>(fn: () => Promise<T | undefined | false>, ms = 45_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out.\nCore output:\n${coreOut.slice(-1200)}`);
    await sleep(150);
  }
}
const result = async (id: string) => (await events(id)).find((e) => e.ok && e.kind === "result") as Extract<DecodedEvent, { kind: "result" }> | undefined;
const request = async (id: string) => (await events(id)).find((e) => e.ok && e.kind === "approval_request") as Extract<DecodedEvent, { kind: "approval_request" }> | undefined;
async function answer(jobId: string, approvalId: string, decision: "approve" | "deny") {
  const d = await buildApprovalDocument({ deviceId, jobId, approvalId, decision, keys });
  await setDoc(doc(jobRef(jobId), "responses", approvalId), d);
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "ultron-full-home-"));
  work = mkdtempSync(join(tmpdir(), "ultron-full-work-"));
  mkdirSync(f("docs"));
  for (const n of ["approve.txt", "deny.txt", "timeout.txt", "cancel.txt"]) writeFileSync(f(n), n);

  const ownerUid = await signUp("owner-full@example.com", "owner-pass-123");
  const laptopUid = await signUp("laptop-full@example.com", "laptop-pass-123");
  const rulesFile = join(here, "..", "..", "..", "protocol", "firestore.rules");
  const content = readFileSync(rulesFile, "utf8").replace("REPLACE_WITH_OWNER_UID", ownerUid).replace("REPLACE_WITH_LAPTOP_UID", laptopUid);
  const put = await fetch(`http://${FS}/emulator/v1/projects/${PROJECT}:securityRules`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ rules: { files: [{ name: "firestore.rules", content }] } }),
  });
  if (!put.ok) throw new Error("rules not loaded: " + (await put.text()));

  const cfg: Config = {
    firebase: { apiKey: "fake-api-key-for-emulator", authDomain: `${PROJECT}.firebaseapp.com`, projectId: PROJECT, appId: "1:1:web:1" },
    officeId: OFFICE, laptop: { email: "laptop-full@example.com", password: "laptop-pass-123" },
  };
  const app = initializeApp(cfg.firebase, "phone");
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${AUTH}`, { disableWarnings: true });
  ownerDb = initializeFirestore(app, { experimentalAutoDetectLongPolling: true });
  connectFirestoreEmulator(ownerDb, FS.split(":")[0]!, Number(FS.split(":")[1]));
  await signInWithEmailAndPassword(auth, "owner-full@example.com", "owner-pass-123");

  const master = crypto.getRandomValues(new Uint8Array(32));
  deviceId = newId();
  keys = await deriveKeys(await importMasterKey(master), { extractable: false });
  const now = Date.now() / 1000;
  writeFileSync(join(home, "devices.json"), JSON.stringify({ devices: { [deviceId]: { label: "Full phone", key: "raw:" + b64uEncode(master), status: "pending", created: now, expires: now + 3600 } } }));

  const del = (n: string) => ({ text: "Deleting the file.", calls: [{ name: "file_controller", args: { action: "delete", path: f(n) } }] });
  const script = [
    { text: "Listing.", calls: [{ name: "file_controller", args: { action: "list", path: work } }] },
    { text: "There is a docs folder and four text files.", calls: [] },
    del("approve.txt"), { text: "Deleted approve.txt.", calls: [] },
    del("deny.txt"), { text: "Left deny.txt alone because it was denied.", calls: [] },
    del("timeout.txt"), { text: "Left timeout.txt alone: no answer arrived.", calls: [] },
    del("cancel.txt"), { text: "unused", calls: [] },
  ];
  const scriptFile = join(home, "script.json");
  writeFileSync(scriptFile, JSON.stringify(script));
  proc = spawn(python, ["-m", "ultron_agent", "serve"], {
    cwd: agentDir,
    env: { ...process.env, ULTRON_HOME: home, ULTRON_SCRIPTED_MODEL: scriptFile, ULTRON_APPROVAL_TIMEOUT: "6", QT_QPA_PLATFORM: "offscreen", PYTHONIOENCODING: "utf-8" },
  });
  proc.stdout?.on("data", (d) => (coreOut += d));
  proc.stderr?.on("data", (d) => (coreOut += d));
  await waitFor(() => existsSync(join(home, "link.json")), 90_000);

  bus = await FirestoreBus.connect(cfg, silentLogger, { FIRESTORE_EMULATOR_HOST: FS, FIREBASE_AUTH_EMULATOR_HOST: AUTH });
  const link = new CoreLink(() => readLinkFile(home), "full", silentLogger, { min: 100, max: 500 });
  const heartbeat = new Heartbeat((s) => bus.writeStatus(s), "full", { intervalMs: 60_000, minGapMs: 50 });
  bridge = new Bridge({ bus, link, heartbeat, log: silentLogger });
  await bridge.start();
  await waitFor(() => link.ready, 60_000);
}, 180_000);

afterAll(async () => {
  await bridge?.stop();
  proc?.kill();
  await sleep(300);
});

describe("full stack on the emulators", () => {
  it("1. read-only task: no approval, encrypted result, job done", async () => {
    const id = await submit("what is in my work folder?");
    const res = await until(() => result(id));
    expect(res).toMatchObject({ status: "done", text: "There is a docs folder and four text files." });
    expect(await request(id)).toBeUndefined();
    expect(await state(id)).toBe("done");
    expect((await events(id)).every((e) => e.ok)).toBe(true);
  }, 90_000);

  it("2. approve: the delete waits, then really happens", async () => {
    const id = await submit("delete approve.txt");
    const req = await until(() => request(id));
    expect(req.request.risk).toBe("danger");
    expect(await state(id)).toBe("awaiting_approval");
    expect(existsSync(f("approve.txt"))).toBe(true);
    await answer(id, req.request.approvalId, "approve");
    await until(() => result(id));
    expect(existsSync(f("approve.txt"))).toBe(false);
  }, 90_000);

  it("3. deny: the file is untouched", async () => {
    const id = await submit("delete deny.txt");
    const req = await until(() => request(id));
    await answer(id, req.request.approvalId, "deny");
    await until(() => result(id));
    expect(existsSync(f("deny.txt"))).toBe(true);
  }, 90_000);

  it("4. no answer: denied automatically after the timeout", async () => {
    const id = await submit("delete timeout.txt");
    await until(() => request(id));
    const res = await until(() => result(id), 60_000);
    expect(res.status).toBe("done");
    expect(existsSync(f("timeout.txt"))).toBe(true);
    const texts = (await events(id)).filter((e) => e.ok && e.kind === "progress").map((e) => (e.ok && "text" in e ? e.text : ""));
    expect(texts.some((t) => t.includes("No answer"))).toBe(true);
  }, 90_000);

  it("5. a command with garbage ciphertext (right shape, wrong key) is rejected and nothing runs", async () => {
    const id = await submit("format the disk", { wrongKey: true });
    await until(async () => (await state(id)) === "rejected");
    expect((await getDoc(jobRef(id))).data()?.errorCode).toBe("bad_auth");
    expect((await getDocs(collection(jobRef(id), "events"))).size).toBe(0);
  }, 60_000);

  it("6. an already-expired job is marked expired and never runs", async () => {
    const id = await submit("too late", { expiresInMs: -5000 });
    await until(async () => (await state(id)) === "expired");
  }, 30_000);

  it("7. the phone cannot replay a job id or change state/event data (the rules refuse)", async () => {
    const id = await submit("never runs", { wrongKey: true }); // wrong key: it is rejected and consumes no model reply
    await expect(submit("replay", { id })).rejects.toThrow();
    await expect(updateDoc(jobRef(id), { state: "done" })).rejects.toThrow();
    await expect(setDoc(doc(jobRef(id), "events", "000099"), { seq: 99, kind: "result", deviceId, at: 1, env: { v: 1, n: "AAAAAAAAAAAAAAAA", c: "B".repeat(40) } })).rejects.toThrow();
  }, 30_000);

  it("8. cancel while waiting for approval: nothing is deleted and the job ends cancelled", async () => {
    const id = await submit("delete cancel.txt");
    await until(() => request(id));
    await updateDoc(jobRef(id), { cancelRequested: true });
    const res = await until(() => result(id));
    expect(res.status).toBe("cancelled");
    expect(existsSync(f("cancel.txt"))).toBe(true);
    expect(await state(id)).toBe("cancelled");
  }, 90_000);

  it("9. status document shows the laptop online with the core connected", async () => {
    const snap = (await getDoc(doc(ownerDb, "offices", OFFICE, "status", "laptop"))).data();
    expect(snap).toMatchObject({ coreConnected: true });
    expect(snap?.heartbeatAt).toBeTruthy();
  }, 20_000);
});
