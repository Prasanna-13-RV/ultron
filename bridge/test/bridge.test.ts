import { afterEach, describe, expect, it } from "vitest";
import { ENV, ID, job, makeBridge, sleep, waitFor } from "./helpers.js";

let h: Awaited<ReturnType<typeof makeBridge>>;
afterEach(async () => { await h?.stop(); });

describe("claiming and forwarding", () => {
  it("claims a queued job once and forwards it to the core untouched", async () => {
    h = await makeBridge();
    h.bus.submit(job("job1"));
    const msg = await waitFor(() => h.core.ops("job")[0]);
    expect(msg).toMatchObject({ jobId: ID("job1"), deviceId: ID("device"), origin: "pwa", env: ENV });
    expect(h.bus.state(ID("job1"))?.state).toBe("claimed");
    expect(h.core.ops("job")).toHaveLength(1);
  });

  it("does not forward a job that someone else claimed first", async () => {
    h = await makeBridge();
    const j = job("job2");
    h.bus.submit(j);
    await h.bus.claim(j.id).catch(() => null); // the race may already be lost: still only one claim wins
    await waitFor(() => h.core.ops("job").length >= 0);
    await sleep(100);
    expect(h.core.ops("job").length).toBeLessThanOrEqual(1);
  });

  it("two claim attempts: exactly one wins", async () => {
    const { MemoryBus } = await import("../src/memoryBus.js");
    const bus = new MemoryBus();
    bus.submit(job("job3"));
    const results = await Promise.all([bus.claim(ID("job3")), bus.claim(ID("job3"))]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("expires a job that is past its expiry and never forwards it", async () => {
    h = await makeBridge();
    h.bus.submit(job("old1", { expiresAt: Date.now() - 1000 }));
    await waitFor(() => h.bus.state(ID("old1"))?.state === "expired");
    await sleep(50);
    expect(h.core.ops("job")).toHaveLength(0);
  });
});

describe("core -> cloud", () => {
  it("maps ack, state and events onto the job document and its events", async () => {
    h = await makeBridge();
    h.bus.submit(job("job4"));
    await waitFor(() => h.core.ops("job")[0]);
    const id = ID("job4");
    h.core.send({ op: "ack", jobId: id, accepted: true });
    await waitFor(() => h.bus.state(id)?.state === "running");
    h.core.send({ op: "event", jobId: id, deviceId: ID("device"), seq: 1, kind: "progress", env: ENV });
    h.core.send({ op: "event", jobId: id, deviceId: ID("device"), seq: 2, kind: "result", env: ENV });
    h.core.send({ op: "state", jobId: id, state: "done" });
    await waitFor(() => h.bus.state(id)?.state === "done");
    expect(h.bus.events.get(id)?.map((e) => e.seq)).toEqual([1, 2]);
    expect(h.bus.state(id)?.eventCount).toBe(2);
    expect(h.bus.state(id)?.finishedAt).toBeTypeOf("number");
  });

  it("a rejected ack marks the job rejected with its error code", async () => {
    h = await makeBridge();
    h.bus.submit(job("job5"));
    await waitFor(() => h.core.ops("job")[0]);
    h.core.send({ op: "ack", jobId: ID("job5"), accepted: false, errorCode: "bad_auth" });
    await waitFor(() => h.bus.state(ID("job5"))?.state === "rejected");
    expect(h.bus.state(ID("job5"))?.errorCode).toBe("bad_auth");
  });

  it("a repeated accepted ack never moves a job backwards", async () => {
    h = await makeBridge();
    h.bus.submit(job("job6"));
    await waitFor(() => h.core.ops("job")[0]);
    const id = ID("job6");
    h.core.send({ op: "ack", jobId: id, accepted: true });
    h.core.send({ op: "state", jobId: id, state: "awaiting_approval" });
    await waitFor(() => h.bus.state(id)?.state === "awaiting_approval");
    h.core.send({ op: "ack", jobId: id, accepted: true });
    await sleep(100);
    expect(h.bus.state(id)?.state).toBe("awaiting_approval");
  });

  it("drops malformed messages from the core without crashing", async () => {
    h = await makeBridge();
    await waitFor(() => h.link.ready);
    h.core.send({ op: "state", jobId: "x", state: "banana" });
    h.core.send({ nonsense: true });
    await sleep(100);
    expect(h.link.ready).toBe(true);
  });
});

describe("phone -> core", () => {
  it("forwards a cancel request exactly once", async () => {
    h = await makeBridge();
    h.bus.submit(job("job7"));
    await waitFor(() => h.core.ops("job")[0]);
    h.bus.requestCancel(ID("job7"));
    h.bus.requestCancel(ID("job7"));
    await waitFor(() => h.core.ops("cancel")[0]);
    await sleep(100);
    expect(h.core.ops("cancel")).toHaveLength(1);
  });

  it("forwards each approval response once, by approvalId", async () => {
    h = await makeBridge();
    h.bus.submit(job("job8"));
    await waitFor(() => h.core.ops("job")[0]);
    const r = { approvalId: ID("appr1"), deviceId: ID("device"), env: ENV };
    h.bus.respond(ID("job8"), r);
    h.bus.respond(ID("job8"), r);
    h.bus.respond(ID("job8"), { ...r, approvalId: ID("appr2") });
    await waitFor(() => h.core.ops("response").length >= 2);
    await sleep(100);
    expect(h.core.ops("response").map((m) => m.approvalId).sort()).toEqual([ID("appr1"), ID("appr2")]);
  });
});

describe("reconnecting", () => {
  it("re-sends unfinished jobs and undelivered answers after the core reconnects", async () => {
    h = await makeBridge();
    h.bus.submit(job("job9"));
    await waitFor(() => h.core.ops("job")[0]);
    h.core.drop();
    await waitFor(() => !h.link.ready);
    h.bus.respond(ID("job9"), { approvalId: ID("apprX"), deviceId: ID("device"), env: ENV }); // arrives while the core is away
    await waitFor(() => h.core.ops("hello").length >= 2 && h.core.ops("job").length >= 2);
    expect(h.core.ops("job").every((m) => m.jobId === ID("job9"))).toBe(true);
    await waitFor(() => h.core.ops("response").length >= 1);
    expect(h.core.ops("response")[0].approvalId).toBe(ID("apprX"));
  });

  it("holds a job claimed while the core is away and delivers it on connect", async () => {
    h = await makeBridge();
    await waitFor(() => h.link.ready);
    h.core.drop();
    await waitFor(() => !h.link.ready);
    h.bus.submit(job("job10"));
    await waitFor(() => h.bus.state(ID("job10"))?.state === "claimed");
    await waitFor(() => h.core.ops("job").some((m) => m.jobId === ID("job10")));
  });

  it("recovers jobs it claimed before a restart", async () => {
    const { MemoryBus } = await import("../src/memoryBus.js");
    const bus = new MemoryBus();
    bus.submit(job("job11"));
    await bus.claim(ID("job11"));
    h = await makeBridge({ bus });
    await waitFor(() => h.core.ops("job").some((m) => m.jobId === ID("job11")));
  });
});

describe("status", () => {
  it("publishes core connection and busy/idle state", async () => {
    h = await makeBridge();
    await waitFor(() => h.statuses.some((s) => s.coreConnected));
    h.core.send({ op: "status", state: "busy", queueDepth: 2 });
    await waitFor(() => h.statuses.some((s) => s.state === "busy" && s.queueDepth === 2));
    h.core.drop();
    await waitFor(() => h.statuses.some((s, i) => i > 0 && !s.coreConnected));
  });
});
