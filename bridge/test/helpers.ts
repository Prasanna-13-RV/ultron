import { mkdtempSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { Bridge } from "../src/bridge.js";
import { CoreLink, readLinkFile } from "../src/coreLink.js";
import { Heartbeat } from "../src/heartbeat.js";
import { silentLogger } from "../src/logger.js";
import { MemoryBus } from "../src/memoryBus.js";
import type { JobDoc, StatusDoc } from "../src/protocol.js";
import type { TelegramChannel } from "../src/telegram.js";

export async function waitFor<T>(fn: () => T | undefined | false | null, timeout = 3000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 10));
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A stand-in for the Python core: accepts the bridge, answers hello with ready, records everything. */
export async function fakeCore(token = "tok") {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(wss, "listening");
  const port = (wss.address() as AddressInfo).port;
  const home = mkdtempSync(join(tmpdir(), "ultron-bridge-"));
  writeFileSync(join(home, "link.json"), JSON.stringify({ port, token }));
  const received: any[] = [];
  let sock: WebSocket | null = null;
  let answerHello = true;
  wss.on("connection", (ws, req) => {
    if (req.headers.authorization !== `Bearer ${token}`) return ws.close(4401);
    sock = ws;
    ws.on("message", (d) => {
      const m = JSON.parse(d.toString());
      received.push(m);
      if (m.op === "hello" && answerHello) ws.send(JSON.stringify({ op: "ready", core: "test" }));
    });
  });
  return {
    home,
    received,
    ops: (op: string) => received.filter((m) => m.op === op),
    send: (m: object) => sock!.send(JSON.stringify(m)),
    drop: () => sock?.close(),
    connected: () => sock?.readyState === 1,
    silentHello: () => { answerHello = false; },
    close: async () => { sock?.close(); await new Promise((r) => wss.close(r)); },
  };
}

export const ENV = { v: 1 as const, n: "AAAAAAAAAAAAAAAA", c: "B".repeat(40) };
export const ID = (s: string) => s.padEnd(22, "x");

export function job(id: string, over: Partial<JobDoc> = {}): JobDoc {
  const now = Date.now();
  return { id: ID(id), deviceId: ID("device"), state: "queued", createdAt: now, expiresAt: now + 600_000, env: ENV, cancelRequested: false, ...over };
}

export async function makeBridge(opts: { telegram?: TelegramChannel; bus?: MemoryBus } = {}) {
  const bus = opts.bus ?? new MemoryBus();
  const core = await fakeCore();
  const link = new CoreLink(() => readLinkFile(core.home), "test", silentLogger, { min: 20, max: 100 });
  const statuses: StatusDoc[] = [];
  const heartbeat = new Heartbeat(async (s) => { statuses.push(s); }, "test", { intervalMs: 60_000, minGapMs: 10 });
  const bridge = new Bridge({ bus, link, heartbeat, telegram: opts.telegram, log: silentLogger });
  await bridge.start();
  return {
    bus, core, bridge, link, statuses,
    stop: async () => { await bridge.stop(); await core.close(); },
  };
}
