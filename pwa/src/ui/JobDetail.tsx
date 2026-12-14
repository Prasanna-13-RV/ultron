import { useMemo, useState } from "react";
import { useCommandTexts, useJobDetail } from "../state/data";
import { useNow } from "../state/ui";
import { describeFirestoreError, requestCancel, type Session } from "../lib/jobService";
import {
  isActiveState,
  selectApproval,
  type DecodedEvent,
  type JobSummary,
  type ResponseDecision,
} from "../lib/jobs";
import { ApprovalCard } from "./ApprovalCard";
import { StateBadge, formatWhen } from "./common";

function stateNote(job: JobSummary): string | null {
  switch (job.state) {
    case "queued":
      return "Waiting for your laptop to pick this up…";
    case "rejected":
      return `Your laptop refused this job${job.errorCode ? ` (${job.errorCode})` : ""}. It was not run.`;
    case "expired":
      return "This job expired before your laptop picked it up.";
    case "failed":
      return job.errorCode ? `Failed (${job.errorCode}).` : null;
    default:
      return null;
  }
}

function Step({ e, responses }: { e: DecodedEvent; responses: ReadonlyMap<string, ResponseDecision> }) {
  if (!e.ok) {
    return (
      <li className="step unverified">
        <span className="marker" aria-hidden="true" />
        <div>
          <strong>Could not verify this message</strong>
          <p className="muted small-text">It was not authentic for this phone and is not shown.</p>
        </div>
      </li>
    );
  }
  switch (e.kind) {
    case "progress":
      return (
        <li className="step progress">
          <span className="marker" aria-hidden="true" />
          <div className="pre-wrap">{e.text}</div>
        </li>
      );
    case "tool":
      return (
        <li className="step tool">
          <span className="marker" aria-hidden="true" />
          <div>
            <span className="muted small-text">Tool</span>
            <div className="pre-wrap mono">{e.text}</div>
          </div>
        </li>
      );
    case "error":
      return (
        <li className="step error">
          <span className="marker" aria-hidden="true" />
          <div className="pre-wrap error-text" role="alert">{e.text}</div>
        </li>
      );
    case "approval_request": {
      const d = responses.get(e.request.approvalId);
      const outcome = d === "approve" ? "approved" : d === "deny" ? "denied" : d === "unknown" ? "answered" : null;
      return (
        <li className={`step approval-step ${e.request.risk}`}>
          <span className="marker" aria-hidden="true" />
          <div>
            <span className="muted small-text">Approval requested ({e.request.risk})</span>
            <div className="pre-wrap">{e.request.summary}</div>
            {outcome && <span className="muted small-text">You {outcome} this.</span>}
          </div>
        </li>
      );
    }
    case "result":
      return (
        <li className={`step result ${e.status}`}>
          <span className="marker" aria-hidden="true" />
          <div className="result-box">
            <span className={`badge ${e.status}`}>{e.status === "done" ? "Result" : e.status === "failed" ? "Failed" : "Cancelled"}</span>
            <div className="pre-wrap result-text">{e.text}</div>
          </div>
        </li>
      );
  }
}

export function JobDetail({ session, jobId }: { session: Session; jobId: string }) {
  const { job, events, responses, error } = useJobDetail(session, jobId);
  const now = useNow(500);
  const jobList = useMemo(() => (job ? [job] : null), [job]);
  const texts = useCommandTexts(session, jobList);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);

  const cancel = async () => {
    setCancelBusy(true);
    setCancelError(null);
    try {
      await requestCancel(session, jobId);
    } catch (e) {
      setCancelError(describeFirestoreError(e));
    } finally {
      setCancelBusy(false);
    }
  };

  const back = (
    <a className="back" href="#/">
      ← All jobs
    </a>
  );

  if (job === undefined) {
    return (
      <main className="screen">
        {back}
        {error ? <p className="error-text" role="alert">{error}</p> : <p className="muted">Loading…</p>}
      </main>
    );
  }
  if (job === null) {
    return (
      <main className="screen">
        {back}
        <p className="muted">This job no longer exists. Your laptop removes jobs after 7 days.</p>
      </main>
    );
  }

  const text = texts.get(job.id);
  const approval = selectApproval(events, responses, job.state, now);
  const showApproval = approval !== null && (approval.phase !== "answered" || isActiveState(job.state));
  const note = stateNote(job);
  const active = isActiveState(job.state);

  return (
    <main className="screen">
      {back}
      <section className="card">
        <div className="row between">
          <StateBadge state={job.state} />
          <time className="muted">{formatWhen(job.createdAt)}</time>
        </div>
        <p className={`command pre-wrap${text === null ? " muted" : ""}`}>
          {text === undefined ? "…" : text === null ? "Command sent from another device" : text}
        </p>
        {note && <p className="muted">{note}</p>}
        {active && (
          <div className="row">
            <button className="btn danger-outline" disabled={cancelBusy || job.cancelRequested} onClick={() => void cancel()}>
              {job.cancelRequested ? "Cancel requested…" : cancelBusy ? "Requesting…" : "Cancel job"}
            </button>
          </div>
        )}
        {cancelError && <p className="error-text" role="alert">{cancelError}</p>}
      </section>

      {showApproval && approval && <ApprovalCard key={approval.request.approvalId} view={approval} jobId={jobId} session={session} now={now} />}

      {error && <p className="error-text" role="alert">{error}</p>}
      <h2 className="section-title">Timeline</h2>
      {events.length === 0 && <p className="muted">No updates yet.</p>}
      <ol className="timeline">
        {events.map((e) => (
          <Step key={e.id} e={e} responses={responses} />
        ))}
      </ol>
    </main>
  );
}
