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
export const JOB_LIST_LIMIT = 30;

export type Mode = "auto" | "local";
export type Decision = "approve" | "deny";
export type ApprovalScope = "once" | "job";

export const JOB_OPS = ["run", "workflow.list", "workflow.save", "workflow.delete", "workflow.run", "snapshot", "pause", "resume"] as const;
export type JobOp = (typeof JOB_OPS)[number];
/** Ops the laptop answers by itself (no model). `workflow.run` and `run` are real jobs. */
export const CONTROL_OPS: readonly JobOp[] = ["workflow.list", "workflow.save", "workflow.delete", "snapshot", "pause", "resume"];
export const WORKFLOW_ID_RE = /^[a-z0-9-]{3,40}$/;
const MAX_DEFINITION_JSON_CHARS = 48_000;

export function isControlOp(op: string | undefined | null): boolean {
  return op !== undefined && op !== null && (CONTROL_OPS as readonly string[]).includes(op);
}

export interface WorkflowRef {
  id: string;
  params: Record<string, string>;
}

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

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The plaintext sealed into a job. A plain run is byte-for-byte what older laptops expect. */
export function buildJobPayload(args: {
  text: string;
  mode: Mode;
  now: number;
  op?: JobOp;
  workflow?: WorkflowRef;
  definition?: Record<string, unknown>;
}): Record<string, unknown> {
  const text = validateCommandText(args.text);
  if (args.mode !== "auto" && args.mode !== "local") throw new JobInputError("Unknown mode.");
  const payload: Record<string, unknown> = { text, ts: args.now, mode: args.mode };
  const op = args.op ?? "run";
  if (!(JOB_OPS as readonly string[]).includes(op)) throw new JobInputError("Unknown operation.");
  if (op === "run") return payload;
  payload.op = op;
  if (op === "workflow.run" || op === "workflow.delete") {
    const wf = args.workflow;
    if (!wf || !WORKFLOW_ID_RE.test(wf.id)) throw new JobInputError("Invalid workflow id.");
    const params: Record<string, string> = {};
    for (const [k, v] of Object.entries(wf.params ?? {})) {
      if (typeof v !== "string") throw new JobInputError("Workflow values must be text.");
      params[k] = v;
    }
    payload.workflow = { id: wf.id, params };
  }
  if (op === "workflow.save") {
    if (!isPlainObject(args.definition)) throw new JobInputError("Missing workflow definition.");
    if (JSON.stringify(args.definition).length > MAX_DEFINITION_JSON_CHARS) throw new JobInputError("This workflow is too large.");
    payload.definition = args.definition;
  }
  return payload;
}

export async function buildJobDocument(args: {
  deviceId: string;
  jobId: string;
  text: string;
  mode: Mode;
  keys: DerivedKeys;
  now?: number;
  op?: JobOp;
  workflow?: WorkflowRef;
  definition?: Record<string, unknown>;
}): Promise<JobDocument> {
  const now = args.now ?? Date.now();
  const payload = buildJobPayload({ ...args, now });
  const env = await seal(args.keys.c2l, payload, buildAad("c2l", args.deviceId, args.jobId, "job"));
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
  scope?: ApprovalScope;
}): Promise<ResponseDocument> {
  if (!isValidId(args.approvalId)) throw new JobInputError("Invalid approval id.");
  if (args.decision !== "approve" && args.decision !== "deny") throw new JobInputError("Invalid decision.");
  if (args.scope !== undefined && args.scope !== "once" && args.scope !== "job") throw new JobInputError("Invalid scope.");
  const now = args.now ?? Date.now();
  const payload: Record<string, unknown> = { decision: args.decision, ts: now };
  if (args.scope !== undefined) payload.scope = args.scope;
  const env = await seal(
    args.keys.c2l,
    payload,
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
  return (await resolveCommandInfo(job, remembered, deviceId, keys))?.text ?? null;
}

export interface CommandInfo {
  text: string;
  op: JobOp;
}

function toOp(v: unknown): JobOp {
  return typeof v === "string" && (JOB_OPS as readonly string[]).includes(v) ? (v as JobOp) : "run";
}

/** Like resolveCommandText but also tells which operation the job was (control jobs are hidden from lists). */
export async function resolveCommandInfo(
  job: JobSummary,
  remembered: { text: string; op?: string } | undefined,
  deviceId: string,
  keys: DerivedKeys,
): Promise<CommandInfo | null> {
  if (remembered) return { text: remembered.text, op: toOp(remembered.op) };
  if (job.deviceId !== deviceId) return null;
  try {
    const data = await open(keys.c2l, job.env, buildAad("c2l", deviceId, job.id, "job"));
    return typeof data.text === "string" ? { text: data.text, op: toOp(data.op) } : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- events

export type EventKind = "progress" | "tool" | "approval_request" | "result" | "error";
const EVENT_KINDS: readonly string[] = ["progress", "tool", "approval_request", "result", "error"];

export type ApprovalType = "approve" | "handoff" | "workflow_start";
const APPROVAL_TYPES: readonly string[] = ["approve", "handoff", "workflow_start"];

export interface Grant {
  tool: string;
  actions?: string[];
  risk: "write" | "danger";
  why?: string;
}

export interface ApprovalStep {
  n: number;
  of?: number;
  title?: string;
}

export interface ApprovalRequest {
  approvalId: string;
  tool: string;
  risk: "write" | "danger";
  summary: string;
  details: string;
  expiresAt: number;
  /** Defaults to "approve" when the laptop does not send it. */
  type: ApprovalType;
  /** Which answers the laptop accepts; defaults to ["once"]. */
  scopes: ApprovalScope[];
  grants?: Grant[];
  step?: ApprovalStep;
}

export type ResultStatus = "done" | "failed" | "cancelled";

export type DecodedEvent =
  | { ok: true; id: string; seq: number; at: number; kind: "progress" | "tool" | "error"; text: string }
  | { ok: true; id: string; seq: number; at: number; kind: "result"; status: ResultStatus; text: string; data?: Record<string, unknown> }
  | { ok: true; id: string; seq: number; at: number; kind: "approval_request"; request: ApprovalRequest }
  | { ok: false; id: string; seq: number | null; at: number };

export interface RawEvent {
  id: string;
  data: Record<string, unknown>;
}

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function parseGrants(v: unknown): Grant[] | null {
  if (!Array.isArray(v) || v.length > 30) return null;
  const out: Grant[] = [];
  for (const g of v) {
    if (!isPlainObject(g)) return null;
    const tool = str(g.tool);
    if (!tool || tool.length > 80) return null;
    if (g.risk !== "write" && g.risk !== "danger") return null;
    const grant: Grant = { tool, risk: g.risk };
    if (g.actions !== undefined) {
      if (!Array.isArray(g.actions) || g.actions.length > 40 || g.actions.some((a) => typeof a !== "string")) return null;
      grant.actions = g.actions as string[];
    }
    if (g.why !== undefined) {
      const why = str(g.why);
      if (why === null) return null;
      grant.why = why;
    }
    out.push(grant);
  }
  return out;
}

function parseStep(v: unknown): ApprovalStep | undefined {
  if (!isPlainObject(v) || typeof v.n !== "number" || !Number.isInteger(v.n) || v.n < 1) return undefined;
  const step: ApprovalStep = { n: v.n };
  if (typeof v.of === "number" && Number.isInteger(v.of) && v.of >= v.n) step.of = v.of;
  if (typeof v.title === "string") step.title = v.title;
  return step;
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
  // Unknown type values fail closed: better to let it expire (deny) than to show it as something it is not.
  const type = p.type === undefined || p.type === null ? "approve" : p.type;
  if (typeof type !== "string" || !APPROVAL_TYPES.includes(type)) return null;
  const scopes: ApprovalScope[] = ["once"];
  if (Array.isArray(p.scopes) && p.scopes.includes("job")) scopes.push("job");
  const request: ApprovalRequest = { approvalId, tool, risk, summary, details, expiresAt, type: type as ApprovalType, scopes };
  if (type === "workflow_start") {
    // A grant we cannot read must never be approved blindly.
    const grants = p.grants === undefined ? [] : parseGrants(p.grants);
    if (grants === null) return null;
    request.grants = grants;
  }
  const step = parseStep(p.step);
  if (step) request.step = step;
  return request;
}

/** Whether "Approve for this task" may be offered: only for plain write-level approvals the laptop opted in to. */
export function canApproveForJob(r: ApprovalRequest): boolean {
  return r.type === "approve" && r.risk === "write" && r.scopes.includes("job");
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
      const event: DecodedEvent = { ok: true, id: raw.id, seq, at, kind: "result", status, text };
      if (isPlainObject(p.data)) event.data = p.data;
      return event;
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

/** `data.files` of a result: up to 50 non-empty path strings; anything else is ignored. */
export function resultFiles(data: Record<string, unknown> | undefined): string[] {
  const files = data?.files;
  if (!Array.isArray(files)) return [];
  return files.filter((f): f is string => typeof f === "string" && f.length > 0 && f.length <= 500).slice(0, 50);
}

export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}
