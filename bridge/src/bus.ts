import type { Envelope, JobDoc, JobPatch, ResponseDoc, StatusDoc } from "./protocol.js";

export type Unsubscribe = () => void;

export interface EventWrite {
  seq: number;
  kind: string;
  deviceId: string;
  env: Envelope;
}

/** Everything the bridge needs from the cloud. Two implementations: Firestore and in-memory (tests). */
export interface JobBus {
  /** Calls back for every job that is (or becomes) `queued`. */
  onQueued(cb: (job: JobDoc) => void): Unsubscribe;
  /** Atomically moves queued -> claimed. Returns null if someone else got it first. */
  claim(jobId: string): Promise<JobDoc | null>;
  /** queued -> expired. */
  expire(jobId: string): Promise<void>;
  /** Jobs this laptop claimed that are not finished (for recovery after a restart). */
  listUnfinished(): Promise<JobDoc[]>;
  patchJob(jobId: string, patch: JobPatch): Promise<void>;
  writeEvent(jobId: string, ev: EventWrite): Promise<void>;
  /** Fires once, when the phone sets cancelRequested. */
  watchCancel(jobId: string, cb: () => void): Unsubscribe;
  /** Fires for every response document (each approvalId at most once). */
  watchResponses(jobId: string, cb: (r: ResponseDoc) => void): Unsubscribe;
  writeStatus(status: StatusDoc): Promise<void>;
  /** Deletes jobs (with events and responses) that finished before `before` (ms). Returns how many. */
  cleanup(before: number): Promise<number>;
  close(): Promise<void>;
}
