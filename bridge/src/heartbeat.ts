import type { StatusDoc } from "./protocol.js";

/**
 * Writes the laptop status document: every `intervalMs` (default 20 s) and whenever something changed,
 * but never more than once per `minGapMs` (default 2 s) so a burst of changes costs one write.
 */
export class Heartbeat {
  private state: Omit<StatusDoc, "appVersion"> = { state: "idle", queueDepth: 0, coreConnected: false };
  private timer: NodeJS.Timeout | null = null;
  private pending: NodeJS.Timeout | null = null;
  private lastWrite = 0;
  private stopped = true;

  constructor(
    private write: (status: StatusDoc) => Promise<void>,
    private appVersion: string,
    private opts = { intervalMs: 20_000, minGapMs: 2_000 },
    private now: () => number = Date.now,
    private onError: (e: unknown) => void = () => {},
  ) {}

  start(): void {
    this.stopped = false;
    this.flush();
    this.timer = setInterval(() => this.flush(), this.opts.intervalMs);
  }

  /** Update some fields; schedules a (coalesced) write if anything actually changed. */
  update(patch: Partial<Omit<StatusDoc, "appVersion">>): void {
    const before = JSON.stringify(this.state);
    this.state = { ...this.state, ...patch };
    if (JSON.stringify(this.state) === before || this.stopped) return;
    if (this.pending) return;
    const wait = Math.max(0, this.opts.minGapMs - (this.now() - this.lastWrite));
    this.pending = setTimeout(() => this.flush(), wait);
  }

  /** Final write on shutdown. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.pending) clearTimeout(this.pending);
    this.pending = null;
    this.state = { ...this.state, state: "stopping", coreConnected: false };
    await this.write({ ...this.state, appVersion: this.appVersion }).catch(this.onError);
  }

  private flush(): void {
    if (this.pending) clearTimeout(this.pending);
    this.pending = null;
    this.lastWrite = this.now();
    this.write({ ...this.state, appVersion: this.appVersion }).catch(this.onError);
  }
}
