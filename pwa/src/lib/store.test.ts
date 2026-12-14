import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { deriveKeys, importMasterKey } from "./crypto";
import {
  forgetCommand,
  getCommands,
  loadDevice,
  loadPref,
  pruneCommands,
  rememberCommand,
  savePref,
  saveDevice,
  wipeAll,
} from "./store";

beforeEach(async () => {
  await wipeAll();
});

describe("device store", () => {
  it("returns null when unpaired", async () => {
    expect(await loadDevice()).toBeNull();
  });

  it("round-trips the device with a usable non-extractable key handle", async () => {
    const keyHandle = await importMasterKey(new Uint8Array(32).fill(3));
    await saveDevice({ officeId: "office", deviceId: "AAECAwQFBgcICQoLDA0ODw", label: "Laptop", keyHandle, pairedAt: 1 });
    const d = await loadDevice();
    expect(d?.officeId).toBe("office");
    expect(d?.label).toBe("Laptop");
    expect(d?.keyHandle.extractable).toBe(false);
    const keys = await deriveKeys(d!.keyHandle);
    expect(keys.c2l.extractable).toBe(false);
    // no raw key bytes anywhere in the stored record
    expect(Object.keys(d!).sort()).toEqual(["deviceId", "keyHandle", "label", "officeId", "pairedAt"]);
  });

  it("wipeAll forgets the device and remembered commands", async () => {
    const keyHandle = await importMasterKey(new Uint8Array(32).fill(3));
    await saveDevice({ officeId: "o", deviceId: "d".repeat(22), label: "L", keyHandle, pairedAt: 1 });
    await rememberCommand({ jobId: "j1", text: "hi", mode: "auto", at: 1 });
    await wipeAll();
    expect(await loadDevice()).toBeNull();
    expect((await getCommands()).size).toBe(0);
  });
});

describe("remembered commands", () => {
  it("keeps the op of control jobs and works for commands saved without one", async () => {
    await rememberCommand({ jobId: "c1", text: "workflow.list", mode: "auto", at: 1, op: "workflow.list" });
    await rememberCommand({ jobId: "c2", text: "old style", mode: "auto", at: 2 });
    const m = await getCommands();
    expect(m.get("c1")?.op).toBe("workflow.list");
    expect(m.get("c2")?.op).toBeUndefined();
  });

  it("remembers workflow form values and wipeAll forgets them", async () => {
    expect(await loadPref("wf:a")).toBeNull();
    await savePref("wf:a", { url: "https://x" });
    expect(await loadPref("wf:a")).toEqual({ url: "https://x" });
    await wipeAll();
    expect(await loadPref("wf:a")).toBeNull();
  });

  it("stores, reads and forgets by jobId", async () => {
    await rememberCommand({ jobId: "j1", text: "one", mode: "auto", at: 1 });
    await rememberCommand({ jobId: "j2", text: "two", mode: "local", at: 2 });
    const m = await getCommands();
    expect(m.get("j1")?.text).toBe("one");
    expect(m.get("j2")?.mode).toBe("local");
    await forgetCommand("j1");
    expect((await getCommands()).has("j1")).toBe(false);
  });

  it("prunes commands older than the laptop's retention", async () => {
    const now = 100 * 24 * 3600 * 1000;
    await rememberCommand({ jobId: "old", text: "old", mode: "auto", at: now - 9 * 24 * 3600 * 1000 });
    await rememberCommand({ jobId: "new", text: "new", mode: "auto", at: now - 1000 });
    await pruneCommands(now);
    const m = await getCommands();
    expect([...m.keys()]).toEqual(["new"]);
  });
});
