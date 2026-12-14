import { randomBytes } from "node:crypto";
import type { JobBus, Unsubscribe } from "./bus.js";
import type { CoreLink } from "./coreLink.js";
import type { Heartbeat } from "./heartbeat.js";
import { silentLogger, type Logger } from "./logger.js";
import { TERMINAL, type CoreMessage, type JobDoc, type JobPatch, type JobState, type ResponseDoc } from "./protocol.js";
import type { TelegramChannel } from "./telegram.js";

const DAY = 24 * 3600 * 1000;
export const RETENTION_MS = 7 * DAY;

interface Tracked {
  job: JobDoc;
  state: JobState;
  cancelRequested: boolean;
  cancelSent: boolean;
  responses: Map<string, ResponseDoc>;
  delivered: Set<string>;
  unsubs: Unsubscribe[];
}

export interface BridgeDeps {
  bus: JobBus;
  link: CoreLink;
  heartbeat: Heartbeat;
  telegram?: TelegramChannel;
  log?: Logger;
  now?: () => number;
  newJobId?: () => string;
}

/**
 * Transport only. Moves jobs from the bus to the core and the core's answers back to the bus.
 * It never opens an envelope: it has no keys and does not know what any job says.
 */
export class Bridge {
  private active = new Map<string, Tracked>();
  private seen = new Set<string>();
  private chains = new Map<string, Promise<unknown>>();
  private unsubQueued: Unsubscribe | null = null;
  private cleanupTimer: NodeJS.Timeout | null = null;
  private log: Logger;
  private now: () => number;

  constructor(private d: BridgeDeps) {
    this.log = d.log ?? silentLogger;
    this.now = d.now ?? Date.now;
  }

  async start(): Promise<void> {
    const { link, heartbeat, telegram } = this.d;
    link.on("ready", () => this.onReady());
    link.on("message", (m: CoreMessage) => this.onCore(m));
    link.on("down", () => heartbeat.update({ coreConnected: false }));
    heartbeat.start();
    // Jobs claimed before a restart: pick them up again; the core de-duplicates by jobId.
    try {
      for (const job of await this.d.bus.listUnfinished()) this.track(job);
    } catch (e) {
      this.log.warn(`could not list unfinished jobs: ${(e as Error).message}`);
    }
    this.unsubQueued = this.d.bus.onQueued((job) => void this.onQueued(job));
    link.start();
    if (telegram) await telegram.start().catch((e) => this.log.error(`telegram failed to start: ${e?.message}`));
    this.cleanupTimer = setInterval(() => void this.cleanup(), 3600_000);
    void this.cleanup();
  }

  async stop(): Promise<void> {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    this.unsubQueued?.();
    for (const t of this.active.values()) t.unsubs.forEach((u) => u());
    await Promise.allSettled([...this.chains.values()]);
    await this.d.heartbeat.stop();
    this.d.link.stop();
    await this.d.telegram?.stop().catch(() => {});
    await this.d.bus.close();
  }

  // ── cloud -> core ────────────────────────────────────────────────────────
  private async onQueued(job: JobDoc): Promise<void> {
    if (this.seen.has(job.id) || this.active.has(job.id)) return;
    this.seen.add(job.id);
    try {
      if (job.expiresAt < this.now()) {
        await this.d.bus.expire(job.id);
        return this.log.info("job expired before it was claimed", { jobId: job.id });
      }
      const claimed = await this.d.bus.claim(job.id);
      if (!claimed) return;
      this.log.info("claimed job", { jobId: job.id });
      const t = this.track(claimed);
      if (this.d.link.ready) this.forward(t);
    } catch (e) {
      this.seen.delete(job.id); // let a later snapshot retry
      this.log.warn(`could not claim job: ${(e as Error).message}`, { jobId: job.id });
    }
  }

  private track(job: JobDoc): Tracked {
    const existing = this.active.get(job.id);
    if (existing) return existing;
    const t: Tracked = {
      job, state: job.state, cancelRequested: false, cancelSent: false,
      responses: new Map(), delivered: new Set(), unsubs: [],
    };
    t.unsubs.push(
      this.d.bus.watchCancel(job.id, () => {
        t.cancelRequested = true;
        this.flush(t);
      }),
      this.d.bus.watchResponses(job.id, (r) => {
        if (!t.responses.has(r.approvalId)) t.responses.set(r.approvalId, r);
        this.flush(t);
      }),
    );
    this.active.set(job.id, t);
    return t;
  }

  private forward(t: Tracked): void {
    const j = t.job;
    this.d.link.send({ op: "job", jobId: j.id, deviceId: j.deviceId, origin: "pwa", createdAt: j.createdAt, expiresAt: j.expiresAt, env: j.env });
  }

  /** Sends the phone's cancel and approval answers to the core, each exactly once. */
  private flush(t: Tracked): void {
    if (!this.d.link.ready) return;
    if (t.cancelRequested && !t.cancelSent && this.d.link.send({ op: "cancel", jobId: t.job.id })) t.cancelSent = true;
    for (const [approvalId, r] of t.responses) {
      if (t.delivered.has(approvalId)) continue;
      if (this.d.link.send({ op: "response", jobId: t.job.id, approvalId, deviceId: r.deviceId, env: r.env })) t.delivered.add(approvalId);
    }
  }

  private onReady(): void {
    this.d.heartbeat.update({ coreConnected: true });
    for (const t of this.active.values()) {
      this.forward(t);
      this.flush(t);
    }
  }

  // ── core -> cloud ────────────────────────────────────────────────────────
  /** Writes for one job happen strictly in the order the core sent them. */
  private serial(jobId: string, fn: () => Promise<unknown>): void {
    const prev = this.chains.get(jobId) ?? Promise.resolve();
    const next = prev.then(fn).catch((e) => this.log.warn(`write failed: ${(e as Error).message}`, { jobId }));
    this.chains.set(jobId, next);
    void next.finally(() => {
      if (this.chains.get(jobId) === next) this.chains.delete(jobId);
    });
  }

  private patch(jobId: string, p: JobPatch): void {
    this.serial(jobId, () => this.d.bus.patchJob(jobId, { ...p, updatedAt: this.now() }));
  }

  private finish(t: Tracked): void {
    t.unsubs.forEach((u) => u());
    this.active.delete(t.job.id);
  }

  private onCore(m: CoreMessage): void {
    switch (m.op) {
      case "ack": {
        const t = this.active.get(m.jobId);
        if (!t) return;
        if (m.accepted) {
          if (t.state === "claimed") {
            t.state = "running";
            this.patch(m.jobId, { state: "running" });
          }
        } else {
          t.state = "rejected";
          this.patch(m.jobId, { state: "rejected", errorCode: m.errorCode ?? "bad_request", finishedAt: this.now() });
          this.log.warn("core rejected a job", { jobId: m.jobId, errorCode: m.errorCode });
          this.finish(t);
        }
        return;
      }
      case "state": {
        const t = this.active.get(m.jobId);
        const terminal = (TERMINAL as readonly string[]).includes(m.state);
        if (t) t.state = m.state;
        this.patch(m.jobId, { state: m.state, ...(terminal ? { finishedAt: this.now() } : {}), ...(m.errorCode ? { errorCode: m.errorCode } : {}) });
        if (t && terminal) this.finish(t);
        return;
      }
      case "event": {
        const { jobId, seq } = m;
        this.serial(jobId, async () => {
          await this.d.bus.writeEvent(jobId, { seq, kind: m.kind, deviceId: m.deviceId, env: m.env });
          await this.d.bus.patchJob(jobId, { eventCount: seq, updatedAt: this.now() });
        });
        return;
      }
      case "status":
        this.d.heartbeat.update({ state: m.state, queueDepth: m.queueDepth });
        return;
      case "telegram":
        void this.d.telegram?.send(m.chatId, m.text).catch((e) => this.log.warn(`telegram send failed: ${e?.message}`));
        return;
      case "notify":
        void this.d.telegram?.notify(m.text);
        return;
      case "ready":
        return;
    }
  }

  // ── telegram -> core ─────────────────────────────────────────────────────
  onTelegramText(chatId: string, text: string): void {
    if (!this.d.link.ready) {
      void this.d.telegram?.send(chatId, "The laptop agent is not running right now.").catch(() => {});
      return;
    }
    const jobId = this.d.newJobId?.() ?? randomBytes(16).toString("base64url");
    this.d.link.send({ op: "job", jobId, origin: "telegram", chatId, createdAt: this.now(), text });
  }

  private async cleanup(): Promise<void> {
    try {
      const n = await this.d.bus.cleanup(this.now() - RETENTION_MS);
      if (n) this.log.info(`removed ${n} old job(s)`);
    } catch (e) {
      this.log.warn(`clean-up failed: ${(e as Error).message}`);
    }
  }
}
