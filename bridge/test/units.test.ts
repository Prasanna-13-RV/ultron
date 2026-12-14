import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { Heartbeat } from "../src/heartbeat.js";
import { TelegramChannel, type TelegramApi } from "../src/telegram.js";

describe("Heartbeat", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("coalesces a burst of changes into one write and ignores no-op updates", async () => {
    const write = vi.fn(async () => {});
    const hb = new Heartbeat(write, "t", { intervalMs: 20_000, minGapMs: 2_000 });
    hb.start();
    expect(write).toHaveBeenCalledTimes(1);
    for (let i = 1; i <= 5; i++) hb.update({ queueDepth: i });
    hb.update({ queueDepth: 5 }); // unchanged
    await vi.advanceTimersByTimeAsync(1_999);
    expect(write).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith(expect.objectContaining({ queueDepth: 5, appVersion: "t" }));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(write.mock.calls.length).toBeGreaterThanOrEqual(3); // the 20 s heartbeat
    await hb.stop();
    expect(write).toHaveBeenLastCalledWith(expect.objectContaining({ state: "stopping", coreConnected: false }));
  });
});

class FakeApi implements TelegramApi {
  sent: Array<[string, string]> = [];
  onText: (c: string, t: string) => void = () => {};
  async start(cb: (c: string, t: string) => void) { this.onText = cb; }
  async send(c: string, t: string) { this.sent.push([c, t]); }
  async stop() {}
}

describe("TelegramChannel", () => {
  const make = (pairingMode = false) => {
    const api = new FakeApi();
    const jobs: Array<[string, string]> = [];
    const ch = new TelegramChannel(api, { allowedChatIds: ["111"], pairingMode }, (c, t) => jobs.push([c, t]));
    return { api, jobs, ch };
  };

  it("turns an allow-listed message into a job", () => {
    const { ch, jobs } = make();
    ch.handle("111", "  what is on my desktop?  ");
    expect(jobs).toEqual([["111", "what is on my desktop?"]]);
  });

  it("ignores everyone else silently, including /start", () => {
    const { ch, jobs, api } = make();
    ch.handle("999", "delete everything");
    ch.handle("999", "/start");
    ch.handle("999", "/whoami");
    expect(jobs).toEqual([]);
    expect(api.sent).toEqual([]);
  });

  it("in pairing mode only, tells a stranger their chat id and still creates no job", () => {
    const { ch, jobs, api } = make(true);
    ch.handle("999", "do something");
    expect(api.sent).toEqual([]);
    ch.handle("999", "/whoami");
    expect(api.sent[0]?.[1]).toContain("999");
    expect(jobs).toEqual([]);
  });

  it("does not treat slash commands from the owner as jobs, and has no approve path", () => {
    const { ch, jobs } = make();
    ch.handle("111", "/approve abc");
    ch.handle("111", "/status");
    expect(jobs).toEqual([]);
  });

  it("notify goes to every allow-listed chat", async () => {
    const { ch, api } = make();
    await ch.notify("hello");
    expect(api.sent).toEqual([["111", "hello"]]);
  });
});

describe("loadConfig", () => {
  const good = {
    firebase: { apiKey: "AIzaSyExample0000", authDomain: "x.firebaseapp.com", projectId: "x-proj", appId: "1:2:web:3" },
    officeId: "office-1",
    laptop: { email: "laptop@example.com", password: "secret123" },
  };
  const write = (obj: unknown) => {
    const dir = mkdtempSync(join(tmpdir(), "ultron-cfg-"));
    const file = join(dir, "bridge.json");
    writeFileSync(file, JSON.stringify(obj));
    return file;
  };

  it("loads a valid file", () => {
    expect(loadConfig({}, write(good)).officeId).toBe("office-1");
  });

  it("loads a file that starts with a byte-order mark (Windows editors add one)", () => {
    const dir = mkdtempSync(join(tmpdir(), "ultron-cfg-"));
    const file = join(dir, "bridge.json");
    writeFileSync(file, "\uFEFF" + JSON.stringify(good));
    expect(loadConfig({}, file).officeId).toBe("office-1");
  });

  it("environment variables override the file", () => {
    const cfg = loadConfig({ ULTRON_BRIDGE_OFFICE_ID: "other", ULTRON_BRIDGE_LAPTOP_PASSWORD: "fromenv99" }, write(good));
    expect(cfg.officeId).toBe("other");
    expect(cfg.laptop.password).toBe("fromenv99");
  });

  it("reports every problem without printing secrets", () => {
    const file = write({ ...good, officeId: "bad office!", laptop: { email: "nope", password: "supersecretvalue" } });
    try {
      loadConfig({}, file);
      throw new Error("should have thrown");
    } catch (e: any) {
      expect(e.message).toContain("officeId");
      expect(e.message).toContain("laptop.email");
      expect(e.message).not.toContain("supersecretvalue");
    }
  });

  it("validates the telegram token shape and normalises chat ids to strings", () => {
    const token = "123456789:" + "A".repeat(35);
    const cfg = loadConfig({}, write({ ...good, telegram: { botToken: token, allowedChatIds: [42, "-100"] } }));
    expect(cfg.telegram?.allowedChatIds).toEqual(["42", "-100"]);
    expect(() => loadConfig({}, write({ ...good, telegram: { botToken: "not-a-token" } }))).toThrow(/Telegram/i);
  });
});
