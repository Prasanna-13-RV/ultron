// Firestore access for the phone. Only the writes allowed by protocol/firestore.rules are exposed:
// create job, request cancel (cancelRequested:true only), create approval response.
import {
  collection,
  doc,
  getDoc,
  limit,
  onSnapshot,
  orderBy,
  query,
  setDoc,
  Timestamp,
  updateDoc,
  type DocumentData,
  type Unsubscribe,
} from "firebase/firestore";
import { getDb } from "./firebase";
import {
  buildApprovalDocument,
  buildJobDocument,
  decodeEvents,
  JOB_LIST_LIMIT,
  newJobId,
  parseJob,
  type ApprovalScope,
  type Decision,
  type DisplayState,
  type JobDocument,
  type JobOp,
  type JobSummary,
  type Mode,
  type RawEvent,
  type ResponseDocument,
  type WorkflowRef,
} from "./jobs";
import type { DerivedKeys } from "./crypto";
import { forgetCommand, rememberCommand } from "./store";
import { parseStatus, type RawStatus } from "./status";
import { controlTimeoutMs, interpretControl, type ControlObservation, type ControlOutcome, type ControlRequest } from "./control";

const WRITE_TIMEOUT_MS = 20_000;

export interface Session {
  officeId: string;
  deviceId: string;
  keys: DerivedKeys;
}

const office = (officeId: string) => doc(getDb(), "offices", officeId);

function toMillis(v: unknown): number | null {
  if (v instanceof Timestamp) return v.toMillis();
  return typeof v === "number" ? v : null;
}

export class NotConfirmedError extends Error {
  constructor() {
    super("Not confirmed by the server yet. Check your connection and retry.");
    this.name = "NotConfirmedError";
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new NotConfirmedError()), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

export function errorCode(e: unknown): string {
  return typeof e === "object" && e !== null && "code" in e ? String((e as { code: unknown }).code) : "";
}

export function describeFirestoreError(e: unknown): string {
  if (e instanceof NotConfirmedError) return e.message;
  const code = errorCode(e);
  if (code === "permission-denied") {
    return "Access denied. Sign in with the owner account, and check that this phone's clock is correct.";
  }
  if (code === "unavailable" || code === "deadline-exceeded") return "Cannot reach the server. Check your connection.";
  if (code === "unauthenticated") return "You are signed out. Sign in again.";
  return e instanceof Error && e.message ? e.message : "Something went wrong.";
}

// ---------------------------------------------------------------- sending

export interface PreparedJob {
  jobId: string;
  document: JobDocument;
  text: string;
  mode: Mode;
  op: JobOp;
}

export interface JobExtras {
  op?: JobOp;
  workflow?: WorkflowRef;
  definition?: Record<string, unknown>;
}

export async function prepareJob(session: Session, text: string, mode: Mode, extras: JobExtras = {}): Promise<PreparedJob> {
  const jobId = newJobId();
  const document = await buildJobDocument({ deviceId: session.deviceId, jobId, text, mode, keys: session.keys, ...extras });
  return { jobId, document, text: text.trim(), mode, op: extras.op ?? "run" };
}

/** Writes the job (create). Safe to call again with the same PreparedJob after a failure. */
export async function sendPreparedJob(session: Session, job: PreparedJob): Promise<void> {
  const ref = doc(getDb(), "offices", session.officeId, "jobs", job.jobId);
  // Remember the plaintext first so the list can show it as soon as the snapshot arrives.
  await rememberCommand({ jobId: job.jobId, text: job.text, mode: job.mode, at: job.document.createdAt, op: job.op }).catch(() => undefined);
  try {
    await withTimeout(setDoc(ref, job.document), WRITE_TIMEOUT_MS);
  } catch (e) {
    if (e instanceof NotConfirmedError) throw e;
    // A retry of a write that actually landed is an "update" the rules refuse; check before failing.
    try {
      const snap = await getDoc(ref);
      if (snap.exists()) return;
    } catch {
      /* fall through to the original error */
    }
    await forgetCommand(job.jobId).catch(() => undefined);
    throw e;
  }
}

export async function requestCancel(session: Session, jobId: string): Promise<void> {
  await withTimeout(
    updateDoc(doc(getDb(), "offices", session.officeId, "jobs", jobId), { cancelRequested: true }),
    WRITE_TIMEOUT_MS,
  );
}

export async function sendApproval(
  session: Session,
  jobId: string,
  approvalId: string,
  decision: Decision,
  scope?: ApprovalScope,
): Promise<"sent" | "already_answered"> {
  const document: ResponseDocument = await buildApprovalDocument({
    deviceId: session.deviceId,
    jobId,
    approvalId,
    decision,
    scope,
    keys: session.keys,
  });
  const ref = doc(getDb(), "offices", session.officeId, "jobs", jobId, "responses", approvalId);
  try {
    await withTimeout(setDoc(ref, document), WRITE_TIMEOUT_MS);
    return "sent";
  } catch (e) {
    if (e instanceof NotConfirmedError) throw e;
    try {
      if ((await getDoc(ref)).exists()) return "already_answered";
    } catch {
      /* fall through */
    }
    throw e;
  }
}

// ---------------------------------------------------------------- control operations

export interface ControlHooks {
  /** Called when the laptop is waiting for the user's own approval of this control job (save/delete). */
  onNeedsApproval?: () => void;
  timeoutMs?: number;
}

/**
 * Sends a control job through the normal encrypted job path and resolves with the laptop's answer.
 * Never rejects: every failure is an outcome. On timeout the job is cancelled so an old laptop does not
 * keep working on a label it took for a prompt.
 */
export async function runControl(session: Session, req: ControlRequest, hooks: ControlHooks = {}): Promise<ControlOutcome> {
  let prepared: PreparedJob;
  try {
    prepared = await prepareJob(session, req.text, req.mode, { op: req.op, workflow: req.workflow, definition: req.definition });
    await sendPreparedJob(session, prepared);
  } catch (e) {
    return { kind: "error", message: e instanceof Error && e.name === "JobInputError" ? e.message : describeFirestoreError(e) };
  }
  const jobId = prepared.jobId;
  return new Promise<ControlOutcome>((resolve) => {
    const obs: ControlObservation = { jobState: "queued", errorCode: null, result: null };
    let settled = false;
    let notified = false;
    const unsubs: Unsubscribe[] = [];
    const finish = (o: ControlOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubs.forEach((u) => u());
      resolve(o);
    };
    const evaluate = () => {
      const o = interpretControl(req.op, obs);
      if (o) finish(o);
    };
    const timer = setTimeout(() => {
      void requestCancel(session, jobId).catch(() => undefined);
      finish({ kind: "timeout" });
    }, hooks.timeoutMs ?? controlTimeoutMs(req.op));
    const onError = (e: unknown) => finish({ kind: "error", message: describeFirestoreError(e) });
    unsubs.push(
      subscribeJob(
        session.officeId,
        jobId,
        (j) => {
          if (j) {
            obs.jobState = j.state as DisplayState;
            obs.errorCode = j.errorCode;
          }
          if (j?.state === "awaiting_approval" && !notified) {
            notified = true;
            hooks.onNeedsApproval?.();
          }
          evaluate();
        },
        onError,
      ),
      subscribeEvents(
        session.officeId,
        jobId,
        (raws) => {
          void decodeEvents(raws, { deviceId: session.deviceId, jobId, keys: session.keys }).then((events) => {
            if (settled) return;
            for (const e of events) {
              if (e.ok && e.kind === "result") obs.result = { status: e.status, text: e.text, data: e.data };
            }
            evaluate();
          });
        },
        onError,
      ),
    );
  });
}

// ---------------------------------------------------------------- subscriptions

type OnError = (e: unknown) => void;

export function subscribeJobs(
  officeId: string,
  onJobs: (jobs: JobSummary[]) => void,
  onError: OnError,
): Unsubscribe {
  const q = query(collection(office(officeId), "jobs"), orderBy("createdAt", "desc"), limit(JOB_LIST_LIMIT));
  return onSnapshot(q, (snap) => onJobs(snap.docs.map((d) => parseJob(d.id, d.data()))), onError);
}

export function subscribeJob(
  officeId: string,
  jobId: string,
  onJob: (job: JobSummary | null) => void,
  onError: OnError,
): Unsubscribe {
  return onSnapshot(
    doc(office(officeId), "jobs", jobId),
    (snap) => onJob(snap.exists() ? parseJob(snap.id, snap.data()) : null),
    onError,
  );
}

export function subscribeEvents(
  officeId: string,
  jobId: string,
  onEvents: (events: RawEvent[]) => void,
  onError: OnError,
): Unsubscribe {
  const q = query(collection(office(officeId), "jobs", jobId, "events"), orderBy("seq"));
  return onSnapshot(q, (snap) => onEvents(snap.docs.map((d) => ({ id: d.id, data: d.data() as DocumentData }))), onError);
}

export function subscribeResponses(
  officeId: string,
  jobId: string,
  onResponses: (responses: Array<{ approvalId: string; env: unknown }>) => void,
  onError: OnError,
): Unsubscribe {
  return onSnapshot(
    collection(office(officeId), "jobs", jobId, "responses"),
    (snap) => onResponses(snap.docs.map((d) => ({ approvalId: d.id, env: d.data().env }))),
    onError,
  );
}

export function subscribeStatus(
  officeId: string,
  onStatus: (status: RawStatus | null) => void,
  onError: OnError,
): Unsubscribe {
  return onSnapshot(
    doc(office(officeId), "status", "laptop"),
    (snap) => onStatus(snap.exists() ? parseStatus(snap.data(), toMillis) : null),
    onError,
  );
}
