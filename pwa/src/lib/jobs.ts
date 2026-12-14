// Pure protocol logic for jobs, events and approvals. No Firebase / IndexedDB imports, so it is
// unit-testable. The exact document shapes below mirror protocol/firestore.rules.
import {
  buildAad,
  isValidId,
  newId,
  open,
  seal,
  type DerivedKeys,
  type Envelope,
} from "./crypto";

export const MAX_COMMAND_CHARS = 4000;
export const JOB_TTL_MS = 30 * 60 * 1000;
export const HEARTBEAT_STALE_MS = 45_000;
export const JOB_LIST_LIMIT = 20;

export type Mode = "auto" | "local";
export type Decision = "approve" | "deny";

export const JOB_STATES = [
  "queued",
  "claimed",
  "running",
  "awaiting_approval",
  "done",
  "failed",
  "cancelled",
  "rejected",
  "expired",
] as const;
export type JobState = (typeof JOB_STATES)[number];
export type DisplayState = JobState | "unknown";

export const ACTIVE_STATES: readonly DisplayState[] = ["queued", "claimed", "running", "awaiting_approval"];
export const TERMINAL_STATES: readonly DisplayState[] = ["done", "failed", "cancelled", "rejected", "expired"];

export const STATE_LABELS: Record<DisplayState, string> = {
  queued: "Queued",
  claimed: "Claimed",
  running: "Running",
  awaiting_approval: "Awaiting approval",
  done: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
  rejected: "Rejected",
  expired: "Expired",
  unknown: "Unknown",
};

export function isActiveState(s: DisplayState): boolean {
  return ACTIVE_STATES.includes(s);
}

export function toDisplayState(value: unknown): DisplayState {
  return typeof value === "string" && (JOB_STATES as readonly string[]).includes(value) ? (value as JobState) : "unknown";
}

// ---------------------------------------------------------------- documents the phone writes

/** EXACTLY the fields `allow create` on jobs/{jobId} permits. */
export interface JobDocument {
  v: 1;
  deviceId: string;
  origin: "pwa";
  state: "queued";
  createdAt: number;
  expiresAt: number;
  env: Envelope;
  cancelRequested: false;
}

/** EXACTLY the fields `allow create` on jobs/{jobId}/responses/{approvalId} permits. */
export interface ResponseDocument {
  deviceId: string;
  at: number;
  env: Envelope;
}

export class JobInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JobInputError";
  }
}

export function validateCommandText(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) throw new JobInputError("Type a command first.");
  if (trimmed.length > MAX_COMMAND_CHARS) {
    throw new JobInputError(`Commands are limited to ${MAX_COMMAND_CHARS} characters.`);
  }
  return trimmed;
}

export async function buildJobDocument(args: {
  deviceId: string;
  jobId: string;
  text: string;
  mode: Mode;
  keys: DerivedKeys;
  now?: number;
}): Promise<JobDocument> {
  const text = validateCommandText(args.text);
  if (args.mode !== "auto" && args.mode !== "local") throw new JobInputError("Unknown mode.");
  const now = args.now ?? Date.now();
  const env = await seal(
    args.keys.c2l,
    { text, ts: now, mode: args.mode },
    buildAad("c2l", args.deviceId, args.jobId, "job"),
  );
  return {
    v: 1,
    deviceId: args.deviceId,
    origin: "pwa",
    state: "queued",
    createdAt: now,
    expiresAt: now + JOB_TTL_MS,
    env,
    cancelRequested: false,
  };
}

export function newJobId(): string {
  return newId();
}

export async function buildApprovalDocument(args: {
  deviceId: string;
  jobId: string;
  approvalId: string;
  decision: Decision;
  keys: DerivedKeys;
  now?: number;
}): Promise<ResponseDocument> {
  if (!isValidId(args.approvalId)) throw new JobInputError("Invalid approval id.");
  if (args.decision !== "approve" && args.decision !== "deny") throw new JobInputError("Invalid decision.");
  const now = args.now ?? Date.now();
  const env = await seal(
    args.keys.c2l,
    { decision: args.decision, ts: now },
    buildAad("c2l", args.deviceId, args.jobId, "approval", args.approvalId),
  );
  return { deviceId: args.deviceId, at: now, env };
}

// ---------------------------------------------------------------- jobs read from Firestore

export interface JobSummary {
  id: string;
  state: DisplayState;
  createdAt: number;
  deviceId: string;
  env: unknown;
  cancelRequested: boolean;
  errorCode: string | null;
}

export function parseJob(id: string, data: Record<string, unknown>): JobSummary {
  return {
    id,
    state: toDisplayState(data.state),
    createdAt: typeof data.createdAt === "number" ? data.createdAt : 0,
    deviceId: typeof data.deviceId === "string" ? data.deviceId : "",
    env: data.env,
    cancelRequested: data.cancelRequested === true,
    errorCode: typeof data.errorCode === "string" ? data.errorCode : null,
  };
}

/** Plain text of a job's command, or null when it was sent from another device. */
export async function resolveCommandText(
  job: JobSummary,
  remembered: { text: string } | undefined,
  deviceId: string,
  keys: DerivedKeys,
): Promise<string | null> {
  if (remembered) return remembered.text;
  if (job.deviceId !== deviceId) return null;
  try {
    const data = await open(keys.c2l, job.env, buildAad("c2l", deviceId, job.id, "job"));
    return typeof data.text === "string" ? data.text : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- events

export type EventKind = "progress" | "tool" | "approval_request" | "result" | "error";
const EVENT_KINDS: readonly string[] = ["progress", "tool", "approval_request", "result", "error"];

export interface ApprovalRequest {
  approvalId: string;
  tool: string;
  risk: "write" | "danger";
  summary: string;
  details: string;
  expiresAt: number;
}

export type ResultStatus = "done" | "failed" | "cancelled";

export type DecodedEvent =
  | { ok: true; id: string; seq: number; at: number; kind: "progress" | "tool" | "error"; text: string }
  | { ok: true; id: string; seq: number; at: number; kind: "result"; status: ResultStatus; text: string }
  | { ok: true; id: string; seq: number; at: number; kind: "approval_request"; request: ApprovalRequest }
  | { ok: false; id: string; seq: number | null; at: number };

export interface RawEvent {
  id: string;
  data: Record<string, unknown>;
}

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

export function parseApprovalRequest(p: Record<string, unknown>): ApprovalRequest | null {
  const approvalId = str(p.approvalId);
  const tool = str(p.tool);
  const summary = str(p.summary);
  const details = str(p.details);
  const risk = p.risk;
  const expiresAt = p.expiresAt;
  if (!approvalId || !isValidId(approvalId)) return null;
  if (tool === null || summary === null || details === null) return null;
  if (risk !== "write" && risk !== "danger") return null;
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return null;
  return { approvalId, tool, risk, summary, details, expiresAt };
}

/** Decrypt one event. Anything that cannot be authenticated and validated becomes `ok:false`, never content. */
export async function decodeEvent(
  raw: RawEvent,
  ctx: { deviceId: string; jobId: string; keys: DerivedKeys },
): Promise<DecodedEvent> {
  const at = typeof raw.data.at === "number" ? raw.data.at : 0;
  const seq = raw.data.seq;
  const kind = raw.data.kind;
  const failed: DecodedEvent = {
    ok: false,
    id: raw.id,
    seq: typeof seq === "number" && Number.isInteger(seq) ? seq : null,
    at,
  };
  if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 1) return failed;
  if (!/^[0-9]{6}$/.test(raw.id) || Number(raw.id) !== seq) return failed;
  if (typeof kind !== "string" || !EVENT_KINDS.includes(kind)) return failed;
  let p: Record<string, unknown>;
  try {
    p = await open(ctx.keys.l2c, raw.data.env, buildAad("l2c", ctx.deviceId, ctx.jobId, "event", String(seq)));
  } catch {
    return failed;
  }
  switch (kind as EventKind) {
    case "progress":
    case "tool":
    case "error": {
      const text = str(p.text);
      return text === null ? failed : { ok: true, id: raw.id, seq, at, kind: kind as "progress" | "tool" | "error", text };
    }
    case "result": {
      const text = str(p.text);
      const status = p.status;
      if (text === null || (status !== "done" && status !== "failed" && status !== "cancelled")) return failed;
      return { ok: true, id: raw.id, seq, at, kind: "result", status, text };
    }
    case "approval_request": {
      const request = parseApprovalRequest(p);
      return request ? { ok: true, id: raw.id, seq, at, kind: "approval_request", request } : failed;
    }
  }
}

export async function decodeEvents(
  raws: RawEvent[],
  ctx: { deviceId: string; jobId: string; keys: DerivedKeys },
): Promise<DecodedEvent[]> {
  const out = await Promise.all(raws.map((r) => decodeEvent(r, ctx)));
  return out.sort((a, b) => (a.seq ?? Number.MAX_SAFE_INTEGER) - (b.seq ?? Number.MAX_SAFE_INTEGER));
}

// ---------------------------------------------------------------- approvals

export type ResponseDecision = Decision | "unknown";

/** Decrypt our own approval response (c2l) so the UI can say what was decided. */
export async function decodeResponse(
  approvalId: string,
  env: unknown,
  ctx: { deviceId: string; jobId: string; keys: DerivedKeys },
): Promise<ResponseDecision> {
  try {
    const p = await open(ctx.keys.c2l, env, buildAad("c2l", ctx.deviceId, ctx.jobId, "approval", approvalId));
    return p.decision === "approve" || p.decision === "deny" ? p.decision : "unknown";
  } catch {
    return "unknown";
  }
}

export interface ApprovalView {
  request: ApprovalRequest;
  phase: "pending" | "expired" | "answered";
  decision?: ResponseDecision;
}

/**
 * Only the newest approval request is ever surfaced. It is actionable while the job is
 * awaiting approval, it has not expired and we have not answered it.
 */
export function selectApproval(
  events: DecodedEvent[],
  responses: ReadonlyMap<string, ResponseDecision>,
  jobState: DisplayState,
  now: number,
): ApprovalView | null {
  let newest: Extract<DecodedEvent, { kind: "approval_request" }> | null = null;
  for (const e of events) {
    if (e.ok && e.kind === "approval_request" && (newest === null || e.seq > newest.seq)) newest = e;
  }
  if (!newest) return null;
  const { request } = newest;
  const answered = responses.get(request.approvalId);
  if (answered !== undefined) return { request, phase: "answered", decision: answered };
  if (!isActiveState(jobState)) return null;
  if (now >= request.expiresAt) return { request, phase: "expired" };
  if (jobState === "awaiting_approval") return { request, phase: "pending" };
  return null;
}

export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}
