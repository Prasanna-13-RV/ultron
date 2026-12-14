import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import { silentLogger, type Logger } from "./logger.js";
import { CoreMessage, type BridgeMessage } from "./protocol.js";

export interface LinkInfo {
  port: number;
  token: string;
}

export function readLinkFile(home: string): LinkInfo | null {
  try {
    const j = JSON.parse(readFileSync(join(home, "link.json"), "utf8"));
    return typeof j.port === "number" && typeof j.token === "string" ? { port: j.port, token: j.token } : null;
  } catch {
    return null;
  }
}

/**
 * WebSocket client to the local core. Reconnects forever with back-off, re-reading link.json each time
 * (the core picks a new port and token on every start).
 * Events: "ready" (core said ready), "message" (validated CoreMessage), "down" (connection lost).
 */
export class CoreLink extends EventEmitter {
  private ws: WebSocket | null = null;
  private timer: NodeJS.Timeout | null = null;
  private attempt = 0;
  private stopped = false;
  private _ready = false;

  constructor(
    private readLink: () => LinkInfo | null,
    private bridgeVersion: string,
    private log: Logger = silentLogger,
    private backoff = { min: 500, max: 15000 },
  ) {
    super();
  }

  /** True once the core has answered our hello. */
  get ready(): boolean {
    return this._ready;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.ws?.close();
  }

  send(msg: BridgeMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  private connect(): void {
    if (this.stopped) return;
    const info = this.readLink();
    if (!info) {
      this.log.debug("core link.json not found yet");
      return this.retry();
    }
    const ws = new WebSocket(`ws://127.0.0.1:${info.port}/link`, { headers: { Authorization: `Bearer ${info.token}` } });
    this.ws = ws;
    ws.on("open", () => {
      this.attempt = 0;
      this.log.info("connected to the core");
      this.send({ op: "hello", bridge: this.bridgeVersion });
    });
    ws.on("message", (data) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString());
      } catch {
        return this.log.warn("dropped a non-JSON message from the core");
      }
      const msg = CoreMessage.safeParse(parsed);
      if (!msg.success) return this.log.warn("dropped an invalid message from the core", { op: (parsed as any)?.op });
      if (msg.data.op === "ready") {
        this._ready = true;
        this.emit("ready");
      } else {
        this.emit("message", msg.data);
      }
    });
    ws.on("error", (e) => this.log.debug(`core link error: ${e.message}`));
    ws.on("close", () => {
      if (this.ws === ws) this.ws = null;
      const wasReady = this._ready;
      this._ready = false;
      if (wasReady) this.emit("down");
      this.retry();
    });
  }

  private retry(): void {
    if (this.stopped) return;
    const delay = Math.min(this.backoff.max, this.backoff.min * 2 ** this.attempt++);
    this.timer = setTimeout(() => this.connect(), delay);
  }
}
