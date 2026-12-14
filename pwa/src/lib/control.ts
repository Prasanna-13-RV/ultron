// Control operations (workflow.list/save/delete/run, snapshot, pause, resume): the payload shapes the phone
// sends, how a laptop's answer is interpreted (including laptops that predate the ops), and a tiny cache so
// opening tabs does not create a job every time. Pure: no Firebase / React.
import type { DisplayState, JobOp, Mode, WorkflowRef } from "./jobs";
import { runLabel, serializeParams, type FormValues, type WorkflowDef } from "./workflows";

export type ControlOp = Exclude<JobOp, "run">;

export interface ControlRequest {
  op: ControlOp;
  text: string;
  mode: Mode;
  workflow?: WorkflowRef;
  definition?: Record<string, unknown>;
}

export const controlList = (): ControlRequest => ({ op: "workflow.list", text: "workflow.list", mode: "auto" });
export const controlSnapshot = (): ControlRequest => ({ op: "snapshot", text: "snapshot", mode: "auto" });
export const controlPause = (): ControlRequest => ({ op: "pause", text: "pause", mode: "auto" });
export const controlResume = (): ControlRequest => ({ op: "resume", text: "resume", mode: "auto" });
export const controlSave = (definition: Record<string, unknown>): ControlRequest => ({
  op: "workflow.save",
  text: `workflow.save: ${String(definition.id ?? "")}`.slice(0, 200),
  mode: "auto",
  definition,
});
export const controlDelete = (id: string): ControlRequest => ({
  op: "workflow.delete",
  text: `workflow.delete: ${id}`,
  mode: "auto",
  workflow: { id, params: {} },
});
export const controlRun = (def: WorkflowDef, values: FormValues): ControlRequest => ({
  op: "workflow.run",
  text: runLabel(def),
  mode: def.mode,
  workflow: { id: def.id, params: serializeParams(def, values) },
});

/** How long to wait for the laptop's answer. Save/delete wait for the user's own approval. */
export function controlTimeoutMs(op: ControlOp): number {
  return op === "workflow.save" || op === "workflow.delete" ? 6 * 60_000 : 60_000;
}

// ---------------------------------------------------------------- interpreting the answer

export type ControlOutcome =
  | { kind: "ok"; text: string; data: Record<string, unknown> }
  | { kind: "error"; message: string }
  /** The laptop runs an older Ultron that does not know control operations. */
  | { kind: "update_laptop"; detail?: string }
  | { kind: "timeout" };

export interface ControlObservation {
  jobState: DisplayState;
  errorCode: string | null;
  result: { status: "done" | "failed" | "cancelled"; text: string; data?: Record<string, unknown> } | null;
}

export const UPDATE_LAPTOP_MESSAGE = "Update Ultron on the laptop to use this.";

/** null = keep waiting. */
export function interpretControl(op: ControlOp, obs: ControlObservation): ControlOutcome | null {
  const needsAnswerText = op === "workflow.save" || op === "workflow.delete";
  const { result, jobState } = obs;
  if (result) {
    if (result.status === "done") {
      // An older laptop treats the label as a normal command and answers with prose and no `data`.
      return result.data ? { kind: "ok", text: result.text, data: result.data } : { kind: "update_laptop" };
    }
    if (needsAnswerText) return { kind: "error", message: result.text.trim() || "The laptop did not accept this." };
    if (result.status === "failed") return { kind: "update_laptop", detail: result.text.trim() || undefined };
    return { kind: "error", message: "The laptop cancelled this." };
  }
  switch (jobState) {
    case "rejected":
      return { kind: "update_laptop", detail: obs.errorCode ?? undefined };
    case "failed":
      return needsAnswerText
        ? { kind: "error", message: "The laptop could not do this." }
        : { kind: "update_laptop", detail: obs.errorCode ?? undefined };
    case "expired":
      return { kind: "error", message: "The laptop did not pick this up in time. Is it switched on and online?" };
    case "cancelled":
      return { kind: "error", message: "This was cancelled." };
    default:
      return null;
  }
}

// ---------------------------------------------------------------- snapshot

export interface Snapshot {
  version: string | null;
  paused: boolean | null;
  voice: { enabled: boolean; engine: string } | null;
  models: { cloud: boolean; local: boolean; copilot: boolean } | null;
  fetchedAt: number;
}

function obj(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export function parseSnapshot(data: unknown, now: number): Snapshot {
  const d = obj(data) ?? {};
  const voice = obj(d.voice);
  const models = obj(d.models);
  return {
    version: typeof d.version === "string" ? d.version.slice(0, 40) : null,
    paused: typeof d.paused === "boolean" ? d.paused : null,
    voice: voice && typeof voice.enabled === "boolean" ? { enabled: voice.enabled, engine: typeof voice.engine === "string" ? voice.engine.slice(0, 40) : "" } : null,
    models: models ? { cloud: models.cloud === true, local: models.local === true, copilot: models.copilot === true } : null,
    fetchedAt: now,
  };
}

// ---------------------------------------------------------------- short-lived cache

const cache = new Map<string, { at: number; value: unknown }>();
let legacySince: number | null = null;

export const LIST_TTL_MS = 2 * 60_000;
export const SNAPSHOT_TTL_MS = 30_000;
export const LEGACY_MEMORY_MS = 10 * 60_000;

export function cacheGet<T>(key: string, ttl: number, now: number): T | undefined {
  const hit = cache.get(key);
  return hit && now - hit.at < ttl ? (hit.value as T) : undefined;
}
export function cacheSet(key: string, value: unknown, now: number): void {
  cache.set(key, { at: now, value });
}
export function cacheClear(key?: string): void {
  if (key) cache.delete(key);
  else cache.clear();
  if (!key) legacySince = null;
}

/** Remembers that the laptop did not understand a control op, so tabs stop sending jobs it would run as prompts. */
export function markLegacyLaptop(now: number): void {
  legacySince = now;
}
export function isLegacyLaptop(now: number): boolean {
  return legacySince !== null && now - legacySince < LEGACY_MEMORY_MS;
}
export function clearLegacyLaptop(): void {
  legacySince = null;
}
