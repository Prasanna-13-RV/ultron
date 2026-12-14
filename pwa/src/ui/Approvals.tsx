import { useState } from "react";
import { describeFirestoreError, type Session } from "../lib/jobService";
import { denyAllTargets, nextDenyAllStage, type DenyAllAction, type DenyAllStage, type HistoryItem } from "../lib/inbox";
import { useAppData } from "../state/app";
import { useServices } from "../state/services";
import { ApprovalCard } from "./ApprovalCard";
import { EmptyState, ErrorNote, formatWhen, SkeletonCards } from "./common";
import { Icon } from "./icons";

const OUTCOME_LABEL: Record<HistoryItem["outcome"], string> = {
  approved: "Approved",
  denied: "Denied",
  answered: "Answered",
  expired: "Expired",
};

function HistoryRow({ item }: { item: HistoryItem }) {
  const { request } = item;
  const text = request.type === "handoff" ? "Ultron needed you on the laptop" : request.type === "workflow_start" ? `Workflow: ${request.summary}` : request.summary;
  return (
    <li className="history-row">
      <span className={`outcome ${item.outcome}`}>
        <Icon name={item.outcome === "approved" ? "check" : item.outcome === "expired" ? "clock" : "close"} size={13} />
        {OUTCOME_LABEL[item.outcome]}
      </span>
      <a className="history-text" href={`#/job/${item.jobId}`}>
        <span className="pre-wrap">{text}</span>
        <span className="muted small-text">{item.title}</span>
      </a>
      <time className="muted small-text">{formatWhen(item.at)}</time>
    </li>
  );
}

export function Approvals({ session }: { session: Session }) {
  const services = useServices();
  const { pending, history, now, tasks, jobsError } = useAppData();
  const [stage, setStage] = useState<DenyAllStage>("idle");
  const [note, setNote] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  const step = (a: DenyAllAction) => setStage((s) => nextDenyAllStage(s, a, pending.length));

  const denyAll = async () => {
    const targets = denyAllTargets(pending, Date.now());
    step("confirm");
    setNote(null);
    setFailed(null);
    let ok = 0;
    let firstError: string | null = null;
    for (const t of targets) {
      try {
        await services.sendApproval(session, t.jobId, t.request.approvalId, "deny");
        ok += 1;
      } catch (e) {
        firstError ??= describeFirestoreError(e);
      }
    }
    step("finish");
    setNote(`Denied ${ok} of ${targets.length}.`);
    if (firstError) setFailed(`${targets.length - ok} could not be sent: ${firstError} Try again.`);
  };

  const loading = tasks === null && !jobsError;

  return (
    <main className="screen">
      <div className="row between">
        <h1>Approvals</h1>
        {pending.length >= 2 && stage === "idle" && (
          <button type="button" className="btn small danger-outline" onClick={() => step("ask")}>
            Deny all
          </button>
        )}
      </div>

      {stage !== "idle" && (
        <section className="card confirm-bar" role="alertdialog" aria-label="Deny all requests">
          <strong>Deny all {pending.length} waiting requests?</strong>
          <p className="muted small-text">Tasks waiting on them stop or move on without the action. This cannot be undone.</p>
          <div className="row">
            <button type="button" className="btn" disabled={stage === "running"} onClick={() => step("cancel")} autoFocus>
              Keep them
            </button>
            <button type="button" className="btn danger-outline" disabled={stage === "running"} onClick={() => void denyAll()}>
              {stage === "running" ? "Denying…" : "Yes, deny all"}
            </button>
          </div>
        </section>
      )}
      {note && stage === "idle" && (
        <p className="ok-text" role="status">
          {note}
        </p>
      )}
      {failed && <ErrorNote>{failed}</ErrorNote>}
      {jobsError && <ErrorNote>{jobsError}</ErrorNote>}

      {loading && <SkeletonCards count={2} tall />}
      {!loading && pending.length === 0 && (
        <EmptyState icon="approvals" title="Nothing needs you">
          When Ultron needs a decision — or your help on the laptop — it shows up here.
        </EmptyState>
      )}
      <div className="stack-list">
        {pending.map((p, i) => (
          <ApprovalCard
            key={p.request.approvalId}
            view={{ request: p.request, phase: "pending" }}
            jobId={p.jobId}
            session={session}
            now={now}
            jobTitle={p.title}
            autoFocus={i === 0}
          />
        ))}
      </div>

      {history.length > 0 && (
        <>
          <h2 className="section-title">Recent decisions</h2>
          <ul className="history">
            {history.map((h) => (
              <HistoryRow key={`${h.jobId}:${h.request.approvalId}`} item={h} />
            ))}
          </ul>
        </>
      )}
    </main>
  );
}
