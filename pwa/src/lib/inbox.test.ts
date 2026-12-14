import { describe, expect, it } from "vitest";
import {
  buildActivity,
  buildInbox,
  denyAllTargets,
  describeTitle,
  nextDenyAllStage,
  recentTaskIds,
  visibleJobs,
  type FeedInput,
} from "./inbox";
import { parseApprovalRequest, type ApprovalRequest, type DecodedEvent, type JobSummary, type CommandInfo } from "./jobs";

let n = 0;
const id = () => `AAAAAAAAAAAAAAAAAAAA${String(++n).padStart(2, "0")}`;

const job = (state: JobSummary["state"], over: Partial<JobSummary> = {}): JobSummary => ({
  id: id(),
  state,
  createdAt: 1000,
  deviceId: "d",
  env: null,
  cancelRequested: false,
  errorCode: null,
  ...over,
});

const req = (over: Record<string, unknown> = {}): ApprovalRequest =>
  parseApprovalRequest({ approvalId: id(), tool: "t", risk: "write", summary: "do it", details: "", expiresAt: 100_000, ...over }) as ApprovalRequest;

const approvalEv = (seq: number, request: ApprovalRequest, at = seq * 10): DecodedEvent => ({ ok: true, id: String(seq).padStart(6, "0"), seq, at, kind: "approval_request", request });
const progressEv = (seq: number, text: string, at = seq * 10): DecodedEvent => ({ ok: true, id: String(seq).padStart(6, "0"), seq, at, kind: "progress", text });

const feed = (events: DecodedEvent[], answered: Array<[string, "approve" | "deny"]> = []) => ({ events, responses: new Map(answered) });
const input = (j: JobSummary, events: DecodedEvent[], answered: Array<[string, "approve" | "deny"]> = [], title = "task"): FeedInput => ({ job: j, title, feed: feed(events, answered) });

describe("approvals inbox", () => {
  it("lists pending approvals across jobs, soonest expiry first, danger first on ties", () => {
    const a = req({ expiresAt: 50_000 });
    const b = req({ expiresAt: 20_000 });
    const c = req({ expiresAt: 20_000, risk: "danger" });
    const [ja, jb, jc] = [job("awaiting_approval"), job("awaiting_approval"), job("awaiting_approval")] as [JobSummary, JobSummary, JobSummary];
    const { pending } = buildInbox([input(ja, [approvalEv(1, a)]), input(jb, [approvalEv(1, b)]), input(jc, [approvalEv(1, c)])], 1000);
    expect(pending.map((p) => p.request.approvalId)).toEqual([c.approvalId, b.approvalId, a.approvalId]);
    expect(pending[0]?.jobId).toBe(jc.id);
  });

  it("hides expired and answered requests and non-awaiting jobs", () => {
    const expired = req({ expiresAt: 500 });
    const answered = req();
    const live = req();
    const running = req();
    const jobs = [job("awaiting_approval"), job("awaiting_approval"), job("awaiting_approval"), job("running")] as [JobSummary, JobSummary, JobSummary, JobSummary];
    const { pending } = buildInbox(
      [
        input(jobs[0], [approvalEv(1, expired)]),
        input(jobs[1], [approvalEv(1, answered)], [[answered.approvalId, "approve"]]),
        input(jobs[2], [approvalEv(1, live)]),
        input(jobs[3], [approvalEv(1, running)]),
      ],
      1000,
    );
    expect(pending.map((p) => p.request.approvalId)).toEqual([live.approvalId]);
  });

  it("only the newest request of a job is pending", () => {
    const old = req();
    const fresh = req();
    const j = job("awaiting_approval");
    const { pending } = buildInbox([input(j, [approvalEv(1, old), approvalEv(2, fresh)])], 0);
    expect(pending.map((p) => p.request.approvalId)).toEqual([fresh.approvalId]);
  });

  it("builds history from answered and expired requests, newest first, bounded", () => {
    const a = req();
    const e = req({ expiresAt: 10 });
    const j = job("done");
    const many = Array.from({ length: 30 }, (_, i) => req({ expiresAt: 1 + i })).map((r, i) => approvalEv(i + 3, r, 1000 + i));
    const { history, pending } = buildInbox([input(j, [approvalEv(1, a, 100), approvalEv(2, e, 200)], [[a.approvalId, "deny"]], "my task")], 5000);
    expect(pending).toEqual([]);
    expect(history.map((h) => h.outcome)).toEqual(["expired", "denied"]);
    expect(history[1]?.title).toBe("my task");
    expect(buildInbox([input(j, many)], 5000).history.length).toBe(20);
  });
});

describe("deny all", () => {
  it("must go through the confirm step before running", () => {
    expect(nextDenyAllStage("idle", "confirm", 3)).toBe("idle");
    expect(nextDenyAllStage("idle", "ask", 3)).toBe("confirm");
    expect(nextDenyAllStage("confirm", "confirm", 3)).toBe("running");
    expect(nextDenyAllStage("confirm", "cancel", 3)).toBe("idle");
    expect(nextDenyAllStage("running", "finish", 0)).toBe("idle");
  });

  it("does nothing when nothing is pending", () => {
    expect(nextDenyAllStage("idle", "ask", 0)).toBe("idle");
    expect(nextDenyAllStage("confirm", "confirm", 0)).toBe("idle");
  });

  it("targets only requests still open when confirmed", () => {
    const keep = req({ expiresAt: 5000 });
    const gone = req({ expiresAt: 900 });
    const items = [
      { jobId: "a", title: "a", request: keep, seq: 1 },
      { jobId: "b", title: "b", request: gone, seq: 1 },
    ];
    expect(denyAllTargets(items, 1000).map((i) => i.jobId)).toEqual(["a"]);
  });
});

describe("activity feed", () => {
  it("groups by job, newest group first, newest entry first, ignoring approvals", () => {
    const j1 = job("done", { createdAt: 10 });
    const j2 = job("running", { createdAt: 20 });
    const groups = buildActivity([
      input(j1, [progressEv(1, "a", 100), { ok: true, id: "000002", seq: 2, at: 110, kind: "result", status: "done", text: "fine" }], [], "first"),
      input(j2, [progressEv(1, "b", 300), approvalEv(2, req(), 310), { ok: false, id: "000003", seq: 3, at: 320 }], [], "second"),
    ]);
    expect(groups.map((g) => g.title)).toEqual(["second", "first"]);
    expect(groups[0]?.entries.map((e) => e.kind)).toEqual(["unverified", "progress"]);
    expect(groups[1]?.entries.map((e) => e.text)).toEqual(["fine", "a"]);
    expect(groups[1]?.entries[0]?.status).toBe("done");
  });

  it("skips jobs without events and caps entries per job", () => {
    const j = job("running");
    expect(buildActivity([input(j, [])])).toEqual([]);
    const events = Array.from({ length: 40 }, (_, i) => progressEv(i + 1, `p${i}`));
    expect(buildActivity([input(j, events)], 10)[0]?.entries.length).toBe(10);
  });
});

describe("task lists", () => {
  const info = (op: CommandInfo["op"], text = "x"): CommandInfo => ({ op, text });
  it("hides control jobs and jobs still resolving, keeps runs, workflow runs and foreign jobs", () => {
    const jobs = [job("done"), job("done"), job("done"), job("done"), job("done"), job("done")];
    const cmds = new Map<string, CommandInfo | null>([
      [jobs[0]!.id, info("run")],
      [jobs[1]!.id, info("workflow.list")],
      [jobs[2]!.id, info("workflow.run")],
      [jobs[3]!.id, null],
      [jobs[4]!.id, info("snapshot")],
    ]);
    expect(visibleJobs(jobs, cmds).map((j) => j.id)).toEqual([jobs[0]!.id, jobs[2]!.id, jobs[3]!.id]);
    expect(recentTaskIds(jobs, cmds, 2)).toEqual([jobs[0]!.id, jobs[2]!.id]);
  });

  it("titles control jobs in plain words", () => {
    expect(describeTitle(info("workflow.save", "workflow.save: weekly-report"))).toBe("Save workflow “weekly-report”");
    expect(describeTitle(info("workflow.delete", "workflow.delete: x-y-z"))).toBe("Delete workflow “x-y-z”");
    expect(describeTitle(info("run", "organise Downloads"))).toBe("organise Downloads");
    expect(describeTitle(null)).toBe("Task sent from another device");
    expect(describeTitle(undefined)).toBe("…");
  });
});
