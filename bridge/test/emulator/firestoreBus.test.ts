/**
 * FirestoreBus + Bridge against the real Firestore and Auth emulators with the real security rules.
 * Run with: npm run test:emulator   (starts the emulators and sets FIRESTORE_EMULATOR_HOST / FIREBASE_AUTH_EMULATOR_HOST)
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { initializeApp } from "firebase/app";
import { connectAuthEmulator, getAuth, signInWithEmailAndPassword } from "firebase/auth";
import { collection, connectFirestoreEmulator, doc, getDoc, getDocs, initializeFirestore, setDoc, updateDoc, type Firestore } from "firebase/firestore";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import type { Config } from "../../src/config.js";
import { CoreLink, readLinkFile } from "../../src/coreLink.js";
import { FirestoreBus } from "../../src/firestoreBus.js";
import { Heartbeat } from "../../src/heartbeat.js";
import { silentLogger } from "../../src/logger.js";
import type { JobDoc } from "../../src/protocol.js";
import { ENV, ID, fakeCore, sleep, waitFor } from "../helpers.js";

const PROJECT = "ultron-test";
const OFFICE = "office-emu";
const FS = process.env.FIRESTORE_EMULATOR_HOST ?? "127.0.0.1:8080";
const AUTH = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? "127.0.0.1:9099";

let cfg: Config;
let ownerDb: Firestore;
let bus: FirestoreBus;

async function signUp(email: string, password: string): Promise<string> {
  const res = await fetch(`http://${AUTH}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  return ((await res.json()) as { localId: string }).localId;
}

const jobData = (over: Record<string, unknown> = {}) => {
  const now = Date.now();
  return { v: 1, deviceId: ID("device"), origin: "pwa", state: "queued", createdAt: now, expiresAt: now + 600_000, env: ENV, cancelRequested: false, ...over };
};
const jobRef = (id: string) => doc(ownerDb, "offices", OFFICE, "jobs", id);

beforeAll(async () => {
  const ownerUid = await signUp("owner@example.com", "owner-pass-123");
  const laptopUid = await signUp("laptop@example.com", "laptop-pass-123");
  const rulesFile = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "protocol", "firestore.rules");
  const content = readFileSync(rulesFile, "utf8").replace("REPLACE_WITH_OWNER_UID", ownerUid).replace("REPLACE_WITH_LAPTOP_UID", laptopUid);
  const put = await fetch(`http://${FS}/emulator/v1/projects/${PROJECT}:securityRules`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ rules: { files: [{ name: "firestore.rules", content }] } }),
  });
  if (!put.ok) throw new Error("could not load rules into the emulator: " + (await put.text()));

  cfg = {
    firebase: { apiKey: "fake-api-key-for-emulator", authDomain: `${PROJECT}.firebaseapp.com`, projectId: PROJECT, appId: "1:1:web:1" },
    officeId: OFFICE,
    laptop: { email: "laptop@example.com", password: "laptop-pass-123" },
  };
  // the phone's side: a second Firebase app signed in as the owner
  const ownerApp = initializeApp(cfg.firebase, "owner");
  const ownerAuth = getAuth(ownerApp);
  connectAuthEmulator(ownerAuth, `http://${AUTH}`, { disableWarnings: true });
  ownerDb = initializeFirestore(ownerApp, { experimentalAutoDetectLongPolling: true });
  const [h, p] = FS.split(":");
  connectFirestoreEmulator(ownerDb, h!, Number(p));
  await signInWithEmailAndPassword(ownerAuth, "owner@example.com", "owner-pass-123");

  bus = await FirestoreBus.connect(cfg, silentLogger, { FIRESTORE_EMULATOR_HOST: FS, FIREBASE_AUTH_EMULATOR_HOST: AUTH });
}, 60_000);

afterAll(async () => { await bus?.close(); });

describe("FirestoreBus against the emulator", () => {
  it("sees a queued job, claims it exactly once, and patches state + events the rules allow", async () => {
    const id = ID("fsjob1");
    const seen: JobDoc[] = [];
    const unsub = bus.onQueued((j) => seen.push(j));
    await setDoc(jobRef(id), jobData());
    await waitFor(() => seen.find((j) => j.id === id), 10_000);

    const claims = await Promise.all([bus.claim(id), bus.claim(id)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect((await getDoc(jobRef(id))).data()?.state).toBe("claimed");

    await bus.patchJob(id, { state: "running", updatedAt: Date.now() });
    await bus.writeEvent(id, { seq: 1, kind: "progress", deviceId: ID("device"), env: ENV });
    await bus.patchJob(id, { eventCount: 1 });
    const events = await getDocs(collection(jobRef(id), "events"));
    expect(events.docs.map((d) => d.id)).toEqual(["000001"]);
    expect((await getDoc(jobRef(id))).data()).toMatchObject({ state: "running", eventCount: 1 });
    unsub();
  }, 30_000);

  it("fires cancel and approval-response watchers from what the phone writes", async () => {
    const id = ID("fsjob2");
    await setDoc(jobRef(id), jobData());
    let cancelled = 0;
    const responses: string[] = [];
    const u1 = bus.watchCancel(id, () => cancelled++);
    const u2 = bus.watchResponses(id, (r) => responses.push(r.approvalId));
    await updateDoc(jobRef(id), { cancelRequested: true });
    await setDoc(doc(jobRef(id), "responses", ID("appr1")), { deviceId: ID("device"), at: Date.now(), env: ENV });
    await waitFor(() => cancelled === 1 && responses.length === 1, 10_000);
    expect(responses).toEqual([ID("appr1")]);
    u1(); u2();
  }, 30_000);

  it("writes the status document with a server heartbeat the phone can read", async () => {
    await bus.writeStatus({ state: "idle", appVersion: "t", queueDepth: 0, coreConnected: true });
    const snap = await getDoc(doc(ownerDb, "offices", OFFICE, "status", "laptop"));
    expect(snap.data()).toMatchObject({ state: "idle", coreConnected: true });
    expect(snap.data()?.heartbeatAt).toBeTruthy();
  }, 20_000);

  it("cleanup removes finished jobs with their events and responses", async () => {
    const id = ID("fsjob3");
    await setDoc(jobRef(id), jobData());
    await bus.claim(id);
    await bus.writeEvent(id, { seq: 1, kind: "result", deviceId: ID("device"), env: ENV });
    await setDoc(doc(jobRef(id), "responses", ID("apprZ")), { deviceId: ID("device"), at: 1, env: ENV });
    await bus.patchJob(id, { state: "done", finishedAt: Date.now() - 10 * 24 * 3600 * 1000 });
    const removed = await bus.cleanup(Date.now() - 7 * 24 * 3600 * 1000);
    expect(removed).toBeGreaterThanOrEqual(1);
    expect((await getDoc(jobRef(id))).exists()).toBe(false);
    expect((await getDocs(collection(jobRef(id), "events"))).size).toBe(0);
  }, 30_000);
});

describe("Bridge over the real FirestoreBus", () => {
  it("claims a phone job, forwards it to the core, and writes the core's answer back", async () => {
    const core = await fakeCore();
    const link = new CoreLink(() => readLinkFile(core.home), "emu", silentLogger, { min: 20, max: 100 });
    const heartbeat = new Heartbeat((s) => bus.writeStatus(s), "emu", { intervalMs: 60_000, minGapMs: 20 });
    const bridge = new Bridge({ bus, link, heartbeat, log: silentLogger });
    await bridge.start();
    await waitFor(() => link.ready, 10_000);

    const id = ID("fsjob4");
    await setDoc(jobRef(id), jobData());
    const forwarded = await waitFor(() => core.ops("job").find((m) => m.jobId === id), 15_000);
    expect(forwarded).toMatchObject({ deviceId: ID("device"), origin: "pwa", env: ENV });

    core.send({ op: "ack", jobId: id, accepted: true });
    core.send({ op: "event", jobId: id, deviceId: ID("device"), seq: 1, kind: "result", env: ENV });
    core.send({ op: "state", jobId: id, state: "done" });
    await waitFor(async () => false, 1).catch(() => {});
    for (let i = 0; i < 100; i++) {
      const d = (await getDoc(jobRef(id))).data();
      if (d?.state === "done") break;
      await sleep(100);
    }
    const final = (await getDoc(jobRef(id))).data();
    expect(final).toMatchObject({ state: "done", eventCount: 1 });
    expect(final?.finishedAt).toBeTypeOf("number");
    expect((await getDocs(collection(jobRef(id), "events"))).size).toBe(1);

    await bridge.stop();
    await core.close();
    const status = (await getDoc(doc(ownerDb, "offices", OFFICE, "status", "laptop"))).data();
    expect(status?.state).toBe("stopping");
  }, 60_000);
});
