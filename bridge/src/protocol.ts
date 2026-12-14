import { z } from "zod";

/** Envelope as produced by the phone / core (see protocol/PROTOCOL.md §3). The bridge never opens it. */
export const Envelope = z.object({ v: z.literal(1), n: z.string().length(16), c: z.string().min(22).max(90000) }).strict();
export type Envelope = z.infer<typeof Envelope>;

const Id = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);

export const JOB_STATES = ["queued", "claimed", "running", "awaiting_approval", "done", "failed", "cancelled", "rejected", "expired"] as const;
export type JobState = (typeof JOB_STATES)[number];
export const TERMINAL: readonly JobState[] = ["done", "failed", "cancelled", "rejected", "expired"];
export const ACTIVE: readonly JobState[] = ["claimed", "running", "awaiting_approval"];

export const EVENT_KINDS = ["progress", "tool", "approval_request", "result", "error"] as const;

/** A job document as read from the job bus. */
export interface JobDoc {
  id: string;
  deviceId: string;
  state: JobState;
  createdAt: number;
  expiresAt: number;
  env: Envelope;
  cancelRequested: boolean;
}

export interface ResponseDoc {
  approvalId: string;
  deviceId: string;
  env: Envelope;
}

// ── messages from the core ──────────────────────────────────────────────────
export const CoreMessage = z.discriminatedUnion("op", [
  z.object({ op: z.literal("ready"), core: z.string() }),
  z.object({
    op: z.literal("ack"), jobId: Id, accepted: z.boolean(),
    errorCode: z.enum(["unknown_device", "bad_auth", "replay", "expired", "bad_request"]).optional(),
  }),
  z.object({
    op: z.literal("state"), jobId: Id,
    state: z.enum(["running", "awaiting_approval", "done", "failed", "cancelled"]), errorCode: z.string().max(64).optional(),
  }),
  z.object({
    op: z.literal("event"), jobId: Id, deviceId: Id, seq: z.number().int().min(1).max(999999),
    kind: z.enum(EVENT_KINDS), env: Envelope,
  }),
  z.object({ op: z.literal("telegram"), chatId: z.string().min(1).max(32), text: z.string().max(4000) }),
  z.object({
    op: z.literal("status"), state: z.enum(["idle", "busy", "stopping"]), queueDepth: z.number().int().min(0).max(10000),
  }),
  z.object({ op: z.literal("notify"), text: z.string().max(4000), urgent: z.boolean().optional() }),
]);
export type CoreMessage = z.infer<typeof CoreMessage>;

// ── messages to the core ────────────────────────────────────────────────────
export type BridgeMessage =
  | { op: "hello"; bridge: string }
  | { op: "job"; jobId: string; deviceId: string; origin: "pwa"; createdAt: number; expiresAt: number; env: Envelope }
  | { op: "job"; jobId: string; origin: "telegram"; chatId: string; createdAt: number; text: string }
  | { op: "response"; jobId: string; approvalId: string; deviceId: string; env: Envelope }
  | { op: "cancel"; jobId: string };

export interface StatusDoc {
  state: "idle" | "busy" | "stopping";
  appVersion: string;
  queueDepth: number;
  coreConnected: boolean;
}

/** Fields the laptop account may change on a job document (protocol/firestore.rules). */
export interface JobPatch {
  state?: JobState;
  claimedAt?: number;
  updatedAt?: number;
  finishedAt?: number;
  eventCount?: number;
  errorCode?: string;
}
