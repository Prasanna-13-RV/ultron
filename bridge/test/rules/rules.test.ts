import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from "@firebase/rules-unit-testing";
import { deleteDoc, doc, getDoc, setDoc, updateDoc } from "firebase/firestore";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";

const OWNER = "owner-uid";
const LAPTOP = "laptop-uid";
const OFFICE = "office1";
const DEV = "dev0123456789ABCDEFGHIJ";
const JOB = "job0123456789ABCDEFGHIJ";
const APPR = "appr0123456789ABCDEFGH";
const ENV = { v: 1, n: "AAAAAAAAAAAAAAAA", c: "B".repeat(40) };

let env: RulesTestEnvironment;

const rules = () => {
  const file = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "protocol", "firestore.rules");
  return readFileSync(file, "utf8").replace("REPLACE_WITH_OWNER_UID", OWNER).replace("REPLACE_WITH_LAPTOP_UID", LAPTOP);
};

const validJob = (over: Record<string, unknown> = {}) => {
  const now = Date.now();
  return { v: 1, deviceId: DEV, origin: "pwa", state: "queued", createdAt: now, expiresAt: now + 600_000, env: ENV, cancelRequested: false, ...over };
};
const jobPath = `offices/${OFFICE}/jobs/${JOB}`;

beforeAll(async () => {
  env = await initializeTestEnvironment({ projectId: "ultron-rules-test", firestore: { rules: rules() } });
});
afterAll(async () => { await env?.cleanup(); });
beforeEach(async () => { await env.clearFirestore(); });

const owner = () => env.authenticatedContext(OWNER).firestore();
const laptop = () => env.authenticatedContext(LAPTOP).firestore();
const stranger = () => env.authenticatedContext("someone-else").firestore();
const anon = () => env.unauthenticatedContext().firestore();
const seed = (data: Record<string, unknown> = validJob()) =>
  env.withSecurityRulesDisabled(async (ctx) => { await setDoc(doc(ctx.firestore(), jobPath), data); });

describe("jobs: the phone (owner)", () => {
  it("can create a valid job", async () => { await assertSucceeds(setDoc(doc(owner(), jobPath), validJob())); });

  it.each([
    ["a state other than queued", { state: "running" }],
    ["an extra field", { sneaky: true }],
    ["the wrong origin", { origin: "telegram" }],
    ["an expiry more than 24 h away", { expiresAt: Date.now() + 90_000_000 }],
    ["a timestamp far in the past", { createdAt: Date.now() - 3_600_000, expiresAt: Date.now() + 1000 }],
    ["cancelRequested already true", { cancelRequested: true }],
    ["a malformed envelope", { env: { v: 1, n: "short", c: "x" } }],
    ["an envelope with extra keys", { env: { ...ENV, extra: 1 } }],
    ["a bad device id", { deviceId: "x" }],
  ])("cannot create a job with %s", async (_n, over) => {
    await assertFails(setDoc(doc(owner(), jobPath), validJob(over as Record<string, unknown>)));
  });

  it("cannot create a job under an invalid id", async () => {
    await assertFails(setDoc(doc(owner(), `offices/${OFFICE}/jobs/short`), validJob()));
  });

  it("may only set cancelRequested to true", async () => {
    await seed();
    await assertSucceeds(updateDoc(doc(owner(), jobPath), { cancelRequested: true }));
    await assertFails(updateDoc(doc(owner(), jobPath), { cancelRequested: false }));
    await assertFails(updateDoc(doc(owner(), jobPath), { state: "done" }));
    await assertFails(updateDoc(doc(owner(), jobPath), { cancelRequested: true, state: "done" }));
    await assertFails(updateDoc(doc(owner(), jobPath), { env: { ...ENV, c: "C".repeat(40) } }));
  });

  it("cannot delete jobs", async () => {
    await seed();
    await assertFails(deleteDoc(doc(owner(), jobPath)));
  });

  it("can read jobs, events and the status", async () => {
    await seed();
    await assertSucceeds(getDoc(doc(owner(), jobPath)));
    await assertSucceeds(getDoc(doc(owner(), `offices/${OFFICE}/status/laptop`)));
  });

  it("cannot write events or the laptop status", async () => {
    await seed();
    await assertFails(setDoc(doc(owner(), `${jobPath}/events/000001`), { seq: 1, kind: "result", deviceId: DEV, at: 1, env: ENV }));
    await assertFails(setDoc(doc(owner(), `offices/${OFFICE}/status/laptop`), { state: "idle" }));
  });
});

describe("jobs: the laptop", () => {
  it("cannot create jobs", async () => { await assertFails(setDoc(doc(laptop(), jobPath), validJob())); });

  it("can move a job along with the allowed fields only", async () => {
    await seed();
    await assertSucceeds(updateDoc(doc(laptop(), jobPath), { state: "claimed", claimedAt: 1, updatedAt: 2 }));
    await assertSucceeds(updateDoc(doc(laptop(), jobPath), { state: "done", finishedAt: 3, eventCount: 4, errorCode: "x" }));
    await assertFails(updateDoc(doc(laptop(), jobPath), { env: { ...ENV, c: "C".repeat(40) } }));
    await assertFails(updateDoc(doc(laptop(), jobPath), { deviceId: "otherdevice0000000000000" }));
    await assertFails(updateDoc(doc(laptop(), jobPath), { cancelRequested: true }));
  });

  it("can delete a finished job", async () => {
    await seed();
    await assertSucceeds(deleteDoc(doc(laptop(), jobPath)));
  });

  it("can create an event once and never change it", async () => {
    await seed();
    const ev = { seq: 1, kind: "progress", deviceId: DEV, at: 1, env: ENV };
    await assertSucceeds(setDoc(doc(laptop(), `${jobPath}/events/000001`), ev));
    await assertFails(setDoc(doc(laptop(), `${jobPath}/events/000001`), { ...ev, kind: "result" }));
    await assertFails(updateDoc(doc(laptop(), `${jobPath}/events/000001`), { kind: "error" }));
  });

  it("cannot create a malformed event", async () => {
    await seed();
    await assertFails(setDoc(doc(laptop(), `${jobPath}/events/1`), { seq: 1, kind: "progress", deviceId: DEV, at: 1, env: ENV }));
    await assertFails(setDoc(doc(laptop(), `${jobPath}/events/000002`), { seq: 2, kind: "nonsense", deviceId: DEV, at: 1, env: ENV }));
    await assertFails(setDoc(doc(laptop(), `${jobPath}/events/000003`), { seq: 3, kind: "progress", deviceId: DEV, at: 1, env: ENV, extra: 1 }));
  });

  it("can write the status document", async () => {
    await assertSucceeds(setDoc(doc(laptop(), `offices/${OFFICE}/status/laptop`), { state: "idle", queueDepth: 0 }));
  });
});

describe("approval responses", () => {
  const resp = { deviceId: DEV, at: 1, env: ENV };
  it("the phone can create one; nobody can change it; the laptop cannot forge one", async () => {
    await seed();
    await assertSucceeds(setDoc(doc(owner(), `${jobPath}/responses/${APPR}`), resp));
    await assertFails(setDoc(doc(owner(), `${jobPath}/responses/${APPR}`), { ...resp, at: 2 }));
    await assertFails(updateDoc(doc(owner(), `${jobPath}/responses/${APPR}`), { at: 3 }));
    await assertFails(setDoc(doc(laptop(), `${jobPath}/responses/appr9999999999999999999`), resp));
    await assertSucceeds(getDoc(doc(laptop(), `${jobPath}/responses/${APPR}`)));
  });

  it("rejects malformed responses", async () => {
    await seed();
    await assertFails(setDoc(doc(owner(), `${jobPath}/responses/${APPR}`), { ...resp, extra: 1 }));
    await assertFails(setDoc(doc(owner(), `${jobPath}/responses/bad`), resp));
  });
});

describe("everyone else", () => {
  it("anonymous users and other accounts can read and write nothing", async () => {
    await seed();
    for (const db of [anon(), stranger()]) {
      await assertFails(getDoc(doc(db, jobPath)));
      await assertFails(setDoc(doc(db, `offices/${OFFICE}/jobs/other0123456789ABCDEFGH`), validJob()));
      await assertFails(getDoc(doc(db, `offices/${OFFICE}/status/laptop`)));
      await assertFails(setDoc(doc(db, `offices/${OFFICE}/status/laptop`), { state: "idle" }));
      await assertFails(setDoc(doc(db, `${jobPath}/responses/${APPR}`), { deviceId: DEV, at: 1, env: ENV }));
    }
  });

  it("unknown collections are closed", async () => {
    await assertFails(setDoc(doc(owner(), "secrets/x"), { a: 1 }));
    await assertFails(getDoc(doc(laptop(), "secrets/x")));
  });
});
