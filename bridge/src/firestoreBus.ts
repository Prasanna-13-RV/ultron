import { initializeApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, getAuth, signInWithEmailAndPassword } from "firebase/auth";
import {
  collection, connectFirestoreEmulator, deleteDoc, doc, getDocs, initializeFirestore, onSnapshot, query,
  runTransaction, serverTimestamp, setDoc, updateDoc, where, type DocumentData, type Firestore, type QueryDocumentSnapshot,
} from "firebase/firestore";
import { z } from "zod";
import type { EventWrite, JobBus, Unsubscribe } from "./bus.js";
import type { Config } from "./config.js";
import { silentLogger, type Logger } from "./logger.js";
import { ACTIVE, Envelope, JOB_STATES, type JobDoc, type JobPatch, type ResponseDoc, type StatusDoc } from "./protocol.js";

const JobSchema = z.object({
  deviceId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  state: z.enum(JOB_STATES),
  createdAt: z.number(),
  expiresAt: z.number(),
  env: Envelope,
  cancelRequested: z.boolean().default(false),
});
const ResponseSchema = z.object({ deviceId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/), env: Envelope });

const CREDENTIAL_ERRORS = ["auth/invalid-credential", "auth/wrong-password", "auth/user-not-found", "auth/invalid-email", "auth/user-disabled"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class FirestoreBus implements JobBus {
  private constructor(private db: Firestore, private office: string, private log: Logger) {}

  /** Signs in as the laptop account (retrying while the network is down) and opens Firestore. */
  static async connect(cfg: Config, log: Logger = silentLogger, env: NodeJS.ProcessEnv = process.env): Promise<FirestoreBus> {
    const app: FirebaseApp = initializeApp(cfg.firebase);
    const auth = getAuth(app);
    // Long polling as a fallback keeps this working behind proxies that break streaming connections.
    const db = initializeFirestore(app, { experimentalAutoDetectLongPolling: true });
    if (env.FIREBASE_AUTH_EMULATOR_HOST) connectAuthEmulator(auth, `http://${env.FIREBASE_AUTH_EMULATOR_HOST}`, { disableWarnings: true });
    if (env.FIRESTORE_EMULATOR_HOST) {
      const [host, port] = env.FIRESTORE_EMULATOR_HOST.split(":");
      connectFirestoreEmulator(db, host!, Number(port));
    }
    for (let attempt = 0; ; attempt++) {
      try {
        await signInWithEmailAndPassword(auth, cfg.laptop.email, cfg.laptop.password);
        log.info("signed in to Firebase");
        break;
      } catch (e: any) {
        const code: string = e?.code ?? "";
        if (CREDENTIAL_ERRORS.includes(code)) throw new Error(`Firebase refused the laptop account (${code}). Check laptop.email / laptop.password in bridge.json.`);
        const wait = Math.min(60_000, 1000 * 2 ** Math.min(attempt, 6));
        log.warn(`Firebase sign-in failed (${code || e?.message}); retrying in ${Math.round(wait / 1000)} s`);
        await sleep(wait);
      }
    }
    return new FirestoreBus(db, cfg.officeId, log);
  }

  private jobs() { return collection(this.db, "offices", this.office, "jobs"); }
  private job(id: string) { return doc(this.db, "offices", this.office, "jobs", id); }

  private toJob(d: QueryDocumentSnapshot<DocumentData>): JobDoc | null {
    const parsed = JobSchema.safeParse(d.data());
    if (!parsed.success) {
      this.log.warn("ignored a malformed job document", { jobId: d.id });
      return null;
    }
    return { id: d.id, ...parsed.data };
  }

  /** Re-subscribes after a listener error (e.g. a temporary permission or network problem). */
  private listen(make: (onError: (e: Error) => void) => Unsubscribe, what: string): Unsubscribe {
    let stopped = false;
    let unsub: Unsubscribe = () => {};
    const open = () => {
      if (stopped) return;
      unsub = make((e) => {
        this.log.warn(`${what} listener stopped: ${e.message}; retrying in 10 s`);
        setTimeout(open, 10_000);
      });
    };
    open();
    return () => { stopped = true; unsub(); };
  }

  onQueued(cb: (job: JobDoc) => void): Unsubscribe {
    return this.listen(
      (onError) => onSnapshot(query(this.jobs(), where("state", "==", "queued")), (snap) => {
        for (const c of snap.docChanges()) {
          if (c.type !== "added") continue;
          const job = this.toJob(c.doc);
          if (job) cb(job);
        }
      }, onError),
      "job queue",
    );
  }

  async claim(jobId: string): Promise<JobDoc | null> {
    return runTransaction(this.db, async (tx) => {
      const ref = this.job(jobId);
      const snap = await tx.get(ref);
      if (!snap.exists() || snap.data().state !== "queued") return null;
      const job = this.toJob(snap as QueryDocumentSnapshot<DocumentData>);
      if (!job) return null;
      const now = Date.now();
      tx.update(ref, { state: "claimed", claimedAt: now, updatedAt: now });
      return { ...job, state: "claimed" as const };
    });
  }

  async expire(jobId: string): Promise<void> {
    const now = Date.now();
    await updateDoc(this.job(jobId), { state: "expired", updatedAt: now, finishedAt: now });
  }

  async listUnfinished(): Promise<JobDoc[]> {
    const snap = await getDocs(query(this.jobs(), where("state", "in", [...ACTIVE])));
    return snap.docs.map((d) => this.toJob(d)).filter((j): j is JobDoc => j !== null);
  }

  async patchJob(jobId: string, patch: JobPatch): Promise<void> {
    await updateDoc(this.job(jobId), { ...patch });
  }

  async writeEvent(jobId: string, ev: EventWrite): Promise<void> {
    await setDoc(doc(this.job(jobId), "events", String(ev.seq).padStart(6, "0")), {
      seq: ev.seq, kind: ev.kind, deviceId: ev.deviceId, at: Date.now(), env: ev.env,
    });
  }

  watchCancel(jobId: string, cb: () => void): Unsubscribe {
    let fired = false;
    return this.listen(
      (onError) => onSnapshot(this.job(jobId), (snap) => {
        if (!fired && snap.exists() && snap.data().cancelRequested === true) {
          fired = true;
          cb();
        }
      }, onError),
      "cancel",
    );
  }

  watchResponses(jobId: string, cb: (r: ResponseDoc) => void): Unsubscribe {
    return this.listen(
      (onError) => onSnapshot(collection(this.job(jobId), "responses"), (snap) => {
        for (const c of snap.docChanges()) {
          if (c.type !== "added") continue;
          const parsed = ResponseSchema.safeParse(c.doc.data());
          if (parsed.success) cb({ approvalId: c.doc.id, ...parsed.data });
          else this.log.warn("ignored a malformed approval response", { jobId });
        }
      }, onError),
      "approvals",
    );
  }

  async writeStatus(status: StatusDoc): Promise<void> {
    await setDoc(doc(this.db, "offices", this.office, "status", "laptop"), { ...status, heartbeatAt: serverTimestamp() });
  }

  async cleanup(before: number): Promise<number> {
    const old = await getDocs(query(this.jobs(), where("finishedAt", "<", before)));
    let n = 0;
    for (const d of old.docs.slice(0, 50)) {
      for (const sub of ["events", "responses"]) {
        const docs = await getDocs(collection(d.ref, sub));
        await Promise.all(docs.docs.map((x) => deleteDoc(x.ref)));
      }
      await deleteDoc(d.ref);
      n++;
    }
    return n;
  }

  async close(): Promise<void> {}
}
