// Small IndexedDB layer: the paired device (with its non-extractable key handle) and a local
// memory of the plaintext commands this phone sent (job text is encrypted in Firestore).

export const DB_NAME = "ultron";
const DB_VERSION = 2;
const DEVICE_STORE = "device";
const COMMAND_STORE = "commands";
const PREF_STORE = "prefs";
const DEVICE_KEY = "current";
const COMMAND_RETENTION_MS = 8 * 24 * 3600 * 1000; // the laptop deletes jobs after 7 days
const MAX_COMMANDS = 200;

export interface StoredDevice {
  officeId: string;
  deviceId: string;
  label: string;
  /** HKDF key material imported with extractable:false. The raw key bytes are never stored. */
  keyHandle: CryptoKey;
  pairedAt: number;
}

export interface StoredCommand {
  jobId: string;
  text: string;
  mode: "auto" | "local";
  at: number;
  /** Absent on commands remembered by older versions of the app = a plain run. */
  op?: string;
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DEVICE_STORE)) db.createObjectStore(DEVICE_STORE);
      if (!db.objectStoreNames.contains(COMMAND_STORE)) db.createObjectStore(COMMAND_STORE, { keyPath: "jobId" });
      if (!db.objectStoreNames.contains(PREF_STORE)) db.createObjectStore(PREF_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB unavailable"));
  });
}

async function run<T>(
  store: string,
  mode: IDBTransactionMode,
  fn: (s: IDBObjectStore) => IDBRequest<T> | void,
): Promise<T | undefined> {
  const db = await open();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction(store, mode);
      const req = fn(tx.objectStore(store));
      tx.oncomplete = () => resolve(req ? req.result : undefined);
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB error"));
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB aborted"));
    });
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------- device

export async function saveDevice(device: StoredDevice): Promise<void> {
  await run(DEVICE_STORE, "readwrite", (s) => s.put(device, DEVICE_KEY));
}

export async function loadDevice(): Promise<StoredDevice | null> {
  const d = await run<StoredDevice>(DEVICE_STORE, "readonly", (s) => s.get(DEVICE_KEY));
  return d ?? null;
}

/** "Forget this device": delete the whole database (key handle, ids, remembered commands). */
export function wipeAll(): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error ?? new Error("Could not delete local data"));
    // Another tab holding the DB open; it is closed on versionchange below, so just wait.
    req.onblocked = () => undefined;
  });
}

// ---------------------------------------------------------------- small preferences (e.g. last workflow values)

export async function savePref(key: string, value: Record<string, string>): Promise<void> {
  await run(PREF_STORE, "readwrite", (s) => s.put(value, key));
}

export async function loadPref(key: string): Promise<Record<string, string> | null> {
  const v = await run<Record<string, string>>(PREF_STORE, "readonly", (s) => s.get(key));
  return v && typeof v === "object" ? v : null;
}

// ---------------------------------------------------------------- remembered commands

export async function rememberCommand(cmd: StoredCommand): Promise<void> {
  await run(COMMAND_STORE, "readwrite", (s) => s.put(cmd));
}

export async function forgetCommand(jobId: string): Promise<void> {
  await run(COMMAND_STORE, "readwrite", (s) => s.delete(jobId));
}

export async function getCommands(): Promise<Map<string, StoredCommand>> {
  const all = (await run<StoredCommand[]>(COMMAND_STORE, "readonly", (s) => s.getAll())) ?? [];
  return new Map(all.map((c) => [c.jobId, c]));
}

export async function pruneCommands(now: number = Date.now()): Promise<void> {
  const all = (await run<StoredCommand[]>(COMMAND_STORE, "readonly", (s) => s.getAll())) ?? [];
  const fresh = all.filter((c) => now - c.at <= COMMAND_RETENTION_MS).sort((a, b) => b.at - a.at);
  const keep = new Set(fresh.slice(0, MAX_COMMANDS).map((c) => c.jobId));
  const drop = all.filter((c) => !keep.has(c.jobId));
  if (drop.length === 0) return;
  await run(COMMAND_STORE, "readwrite", (s) => {
    for (const c of drop) s.delete(c.jobId);
  });
}
