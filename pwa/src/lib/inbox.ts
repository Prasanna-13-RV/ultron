// Cross-job views built from decoded events: the approvals inbox, its history, the bulk "deny all" flow
// and the activity feed. Pure: no Firebase / React.
import {
  isControlOp,
  selectApproval,
  type ApprovalRequest,
  type CommandInfo,
  type DecodedEvent,
  type DisplayState,
  type JobSummary,
  type ResponseDecision,
} from "./jobs";

export interface JobFeed {
  events: DecodedEvent[];
  responses: ReadonlyMap<string, ResponseDecision>;
}

export interface FeedInput {
  job: JobSummary;
  title: string;
  feed: JobFeed;
}

export interface PendingItem {
  jobId: string;
  title: string;
  request: ApprovalRequest;
  seq: number;
}

export type HistoryOutcome = "approved" | "denied" | "answered" | "expired";

export interface HistoryItem {
  jobId: string;
  title: string;
  request: ApprovalRequest;
  outcome: HistoryOutcome;
  at: number;
  seq: number;
}

export const HISTORY_LIMIT = 20;

type ApprovalEvent = Extract<DecodedEvent, { kind: "approval_request" }>;

function approvalEvents(events: DecodedEvent[]): ApprovalEvent[] {
  return events.filter((e): e is ApprovalEvent => e.ok && e.kind === "approval_request");
}

/**
 * Pending = the newest approval request of every job that is awaiting approval, not answered and not expired.
 * Soonest-to-expire first, so the most urgent card is on top; danger before write on equal expiry.
 */
export function buildInbox(inputs: FeedInput[], now: number): { pending: PendingItem[]; history: HistoryItem[] } {
  const pending: PendingItem[] = [];
  const history: HistoryItem[] = [];
  for (const { job, title, feed } of inputs) {
    const view = selectApproval(feed.events, feed.responses, job.state, now);
    const newest = approvalEvents(feed.events).reduce<ApprovalEvent | null>((a, e) => (a === null || e.seq > a.seq ? e : a), null);
    if (view?.phase === "pending" && newest) {
      pending.push({ jobId: job.id, title, request: view.request, seq: newest.seq });
    }
    for (const e of approvalEvents(feed.events)) {
      const answered = feed.responses.get(e.request.approvalId);
      let outcome: HistoryOutcome | null = null;
      if (answered !== undefined) outcome = answered === "approve" ? "approved" : answered === "deny" ? "denied" : "answered";
      else if (now >= e.request.expiresAt) outcome = "expired";
      if (outcome) history.push({ jobId: job.id, title, request: e.request, outcome, at: e.at, seq: e.seq });
    }
  }
  pending.sort(
    (a, b) =>
      a.request.expiresAt - b.request.expiresAt ||
      Number(b.request.risk === "danger") - Number(a.request.risk === "danger") ||
      a.jobId.localeCompare(b.jobId),
  );
  history.sort((a, b) => b.at - a.at || b.seq - a.seq);
  return { pending, history: history.slice(0, HISTORY_LIMIT) };
}

// ---------------------------------------------------------------- deny all

export type DenyAllStage = "idle" | "confirm" | "running";
export type DenyAllAction = "ask" | "cancel" | "confirm" | "finish";

/** There is no way from "idle" to "running" that skips the confirmation step. */
export function nextDenyAllStage(stage: DenyAllStage, action: DenyAllAction, pendingCount: number): DenyAllStage {
  switch (action) {
    case "ask":
      return stage === "idle" && pendingCount > 0 ? "confirm" : stage;
    case "cancel":
      return stage === "confirm" ? "idle" : stage;
    case "confirm":
      return stage === "confirm" ? (pendingCount > 0 ? "running" : "idle") : stage;
    case "finish":
      return "idle";
  }
}

/** What "Deny all" really sends: only requests that are still open at the moment of confirming. */
export function denyAllTargets(pending: PendingItem[], now: number): PendingItem[] {
  return pending.filter((p) => now < p.request.expiresAt);
}

// ---------------------------------------------------------------- activity

export interface ActivityEntry {
  key: string;
  seq: number;
  at: number;
  kind: "progress" | "tool" | "result" | "error" | "unverified";
  text: string;
  status?: "done" | "failed" | "cancelled";
}

export interface ActivityGroup {
  jobId: string;
  title: string;
  state: DisplayState;
  lastAt: number;
  entries: ActivityEntry[];
}

export const ACTIVITY_JOBS = 5;
export const ACTIVITY_PER_JOB = 25;

export function buildActivity(inputs: FeedInput[], perJob: number = ACTIVITY_PER_JOB): ActivityGroup[] {
  const groups: ActivityGroup[] = [];
  for (const { job, title, feed } of inputs) {
    const entries: ActivityEntry[] = [];
    for (const e of feed.events) {
      const key = `${job.id}:${e.id}`;
      const at = e.at || job.createdAt;
      if (!e.ok) entries.push({ key, seq: e.seq ?? 0, at, kind: "unverified", text: "Could not verify this message" });
      else if (e.kind === "result") entries.push({ key, seq: e.seq, at, kind: "result", text: e.text, status: e.status });
      else if (e.kind === "progress" || e.kind === "tool" || e.kind === "error") entries.push({ key, seq: e.seq, at, kind: e.kind, text: e.text });
    }
    if (entries.length === 0) continue;
    entries.sort((a, b) => b.seq - a.seq);
    const shown = entries.slice(0, perJob);
    groups.push({ jobId: job.id, title, state: job.state, lastAt: Math.max(...shown.map((s) => s.at)), entries: shown });
  }
  return groups.sort((a, b) => b.lastAt - a.lastAt);
}

// ---------------------------------------------------------------- job lists

/** Control jobs (workflow.list, snapshot, ...) are plumbing, not tasks: hidden from Home and Activity. */
export function isVisibleTask(info: CommandInfo | null | undefined): boolean {
  if (info === undefined) return false; // still resolving: do not flash it
  if (info === null) return true; // sent from another device
  return !isControlOp(info.op);
}

export function visibleJobs(jobs: JobSummary[], commands: ReadonlyMap<string, CommandInfo | null>): JobSummary[] {
  return jobs.filter((j) => isVisibleTask(commands.get(j.id)));
}

/** Newest first; `jobs` is already ordered newest first by the query. */
export function recentTaskIds(jobs: JobSummary[], commands: ReadonlyMap<string, CommandInfo | null>, n: number = ACTIVITY_JOBS): string[] {
  return visibleJobs(jobs, commands).slice(0, n).map((j) => j.id);
}

export function describeTitle(info: CommandInfo | null | undefined): string {
  if (info === undefined) return "…";
  if (info === null) return "Task sent from another device";
  if (info.op === "workflow.save") return `Save workflow “${info.text.replace(/^workflow\.save:\s*/, "")}”`;
  if (info.op === "workflow.delete") return `Delete workflow “${info.text.replace(/^workflow\.delete:\s*/, "")}”`;
  return info.text;
}
