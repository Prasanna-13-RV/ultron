import type { EventWrite, JobBus, Unsubscribe } from "./bus.js";
import { ACTIVE, TERMINAL, type JobDoc, type JobPatch, type ResponseDoc, type StatusDoc } from "./protocol.js";

interface StoredJob extends JobDoc {
  claimedAt?: number;
  finishedAt?: number;
  errorCode?: string;
  eventCount?: number;
  updatedAt?: number;
}

/** In-memory JobBus for tests. Models the same state machine and claim-once behaviour as Firestore. */
export class MemoryBus implements JobBus {
  jobs = new Map<string, StoredJob>();
  events = new Map<string, EventWrite[]>();
  responses = new Map<string, ResponseDoc[]>();
  statuses: StatusDoc[] = [];
  private queuedListeners = new Set<(job: JobDoc) => void>();
  private cancelListeners = new Map<string, Set<() => void>>();
  private responseListeners = new Map<string, Set<(r: ResponseDoc) => void>>();

  // ── test helpers (what the phone does) ────────────────────────────────────
  submit(job: JobDoc): void {
    const stored: StoredJob = { ...job, state: "queued", cancelRequested: false };
    this.jobs.set(job.id, stored);
    for (const cb of [...this.queuedListeners]) cb({ ...stored });
  }
  requestCancel(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (!job) return;
    job.cancelRequested = true;
    for (const cb of [...(this.cancelListeners.get(jobId) ?? [])]) cb();
  }
  respond(jobId: string, r: ResponseDoc): void {
    const list = this.responses.get(jobId) ?? [];
    list.push(r);
    this.responses.set(jobId, list);
    for (const cb of [...(this.responseListeners.get(jobId) ?? [])]) cb(r);
  }
  state(jobId: string) {
    return this.jobs.get(jobId);
  }

  // ── JobBus ────────────────────────────────────────────────────────────────
  onQueued(cb: (job: JobDoc) => void): Unsubscribe {
    this.queuedListeners.add(cb);
    for (const job of this.jobs.values()) if (job.state === "queued") cb({ ...job });
    return () => this.queuedListeners.delete(cb);
  }
  async claim(jobId: string): Promise<JobDoc | null> {
    const job = this.jobs.get(jobId);
    if (!job || job.state !== "queued") return null;
    job.state = "claimed";
    job.claimedAt = Date.now();
    return { ...job };
  }
  async expire(jobId: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (job?.state === "queued") job.state = "expired";
  }
  async listUnfinished(): Promise<JobDoc[]> {
    return [...this.jobs.values()].filter((j) => (ACTIVE as readonly string[]).includes(j.state)).map((j) => ({ ...j }));
  }
  async patchJob(jobId: string, patch: JobPatch): Promise<void> {
    const job = this.jobs.get(jobId);
    if (job) Object.assign(job, patch);
  }
  async writeEvent(jobId: string, ev: EventWrite): Promise<void> {
    const list = this.events.get(jobId) ?? [];
    if (list.some((e) => e.seq === ev.seq)) return; // events are create-only
    list.push(ev);
    this.events.set(jobId, list);
  }
  watchCancel(jobId: string, cb: () => void): Unsubscribe {
    const set = this.cancelListeners.get(jobId) ?? new Set();
    set.add(cb);
    this.cancelListeners.set(jobId, set);
    if (this.jobs.get(jobId)?.cancelRequested) queueMicrotask(cb);
    return () => set.delete(cb);
  }
  watchResponses(jobId: string, cb: (r: ResponseDoc) => void): Unsubscribe {
    const set = this.responseListeners.get(jobId) ?? new Set();
    set.add(cb);
    this.responseListeners.set(jobId, set);
    for (const r of this.responses.get(jobId) ?? []) queueMicrotask(() => cb(r));
    return () => set.delete(cb);
  }
  async writeStatus(status: StatusDoc): Promise<void> {
    this.statuses.push({ ...status });
  }
  async cleanup(before: number): Promise<number> {
    let n = 0;
    for (const [id, job] of this.jobs) {
      if ((TERMINAL as readonly string[]).includes(job.state) && (job.finishedAt ?? Infinity) < before) {
        this.jobs.delete(id);
        this.events.delete(id);
        this.responses.delete(id);
        n++;
      }
    }
    return n;
  }
  async close(): Promise<void> {}
}
