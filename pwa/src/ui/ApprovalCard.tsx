import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { describeFirestoreError, type Session } from "../lib/jobService";
import { canApproveForJob, formatCountdown, type ApprovalScope, type ApprovalView, type Decision } from "../lib/jobs";
import { toolLabel } from "../lib/workflows";
import { useServices } from "../state/services";
import { Icon } from "./icons";
import { RiskChip } from "./common";

const HOLD_MS = 1000;

/** Press-and-hold confirmation (pointer or Space/Enter); releasing early cancels. */
function HoldButton({ onConfirm, disabled, label }: { onConfirm: () => void; disabled: boolean; label: string }) {
  const [holding, setHolding] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const stop = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setHolding(false);
  };
  const start = () => {
    if (disabled || timer.current) return;
    setHolding(true);
    timer.current = setTimeout(() => {
      timer.current = null;
      setHolding(false);
      onConfirm();
    }, HOLD_MS);
  };
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  return (
    <button
      type="button"
      className={`btn approve hold${holding ? " holding" : ""}`}
      disabled={disabled}
      aria-label={`${label} — press and hold for one second`}
      onPointerDown={(e: PointerEvent) => {
        e.preventDefault();
        start();
      }}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e: KeyboardEvent) => {
        if ((e.key === " " || e.key === "Enter") && !e.repeat) {
          e.preventDefault();
          start();
        }
      }}
      onKeyUp={stop}
      onBlur={stop}
    >
      <span className="hold-fill" aria-hidden="true" />
      <span className="hold-label">{holding ? "Keep holding…" : `${label} (hold 1s)`}</span>
    </button>
  );
}

interface Props {
  view: ApprovalView;
  jobId: string;
  session: Session;
  now: number;
  /** Shown as a link to the task (inbox). */
  jobTitle?: string;
  /** Put keyboard focus on the safe choice (Deny). Only one card should ask for it. */
  autoFocus?: boolean;
}

export function ApprovalCard({ view, jobId, session, now, jobTitle, autoFocus }: Props) {
  const services = useServices();
  const { request } = view;
  const titleId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<{ decision: Decision; scope?: ApprovalScope } | null>(null);

  const decide = async (decision: Decision, scope?: ApprovalScope) => {
    if (busy || sent) return;
    setBusy(true);
    setError(null);
    try {
      await services.sendApproval(session, jobId, request.approvalId, decision, scope);
      setSent({ decision, scope });
    } catch (e) {
      setError(describeFirestoreError(e));
    } finally {
      setBusy(false);
    }
  };

  if (view.phase === "answered") {
    const d = view.decision;
    return (
      <section className="card approval done-card" aria-label="Approval answered">
        <strong>{d === "approve" ? "You approved this." : d === "deny" ? "You denied this." : "You answered this request."}</strong>
        <p className="muted">{request.summary}</p>
      </section>
    );
  }

  if (view.phase === "expired") {
    return (
      <section className="card approval expired" role="status" aria-label="Approval expired">
        <strong>Expired — denied automatically</strong>
        <p className="muted">{request.summary}</p>
      </section>
    );
  }

  const type = request.type;
  const remaining = request.expiresAt - now;
  const dangerGrant = type === "workflow_start" && (request.grants ?? []).some((g) => g.risk === "danger");
  const danger = request.risk === "danger" || dangerGrant;
  const disabled = busy || sent !== null;
  const offerJob = canApproveForJob(request);

  const sentText = sent
    ? sent.decision === "deny"
      ? type === "handoff" || type === "workflow_start"
        ? "Cancelled."
        : "Denied."
      : type === "handoff"
        ? "Continuing."
        : sent.scope === "job"
          ? "Approved for this task."
          : "Approved once."
    : "";

  return (
    <section
      className={`card approval ${danger ? "danger" : "write"} t-${type}`}
      role="alertdialog"
      aria-labelledby={titleId}
    >
      <div className="approval-head">
        <span className="head-left">
          {type === "handoff" ? (
            <span className="chip-needs">
              <Icon name="hand" size={13} />
              Needs you
            </span>
          ) : type === "workflow_start" ? (
            <>
              <span className="chip-flow">
                <Icon name="workflows" size={13} />
                Workflow
              </span>
              {danger && <RiskChip risk="danger" />}
            </>
          ) : (
            <RiskChip risk={request.risk} />
          )}
        </span>
        <span className="countdown mono" aria-label="Time left to decide">
          <Icon name="clock" size={14} /> {formatCountdown(remaining)}
        </span>
      </div>

      <h2 id={titleId}>
        {type === "handoff" ? "Ultron needs you on the laptop" : type === "workflow_start" ? "Run this workflow?" : request.summary}
      </h2>
      {jobTitle && (
        <p className="job-ref">
          <span className="muted">Task · </span>
          <a href={`#/job/${jobId}`}>{jobTitle}</a>
        </p>
      )}
      {request.step && (
        <p className="muted small-text">
          Step {request.step.n}
          {request.step.of ? ` of ${request.step.of}` : ""}
          {request.step.title ? ` · ${request.step.title}` : ""}
        </p>
      )}

      {type === "approve" && (
        <>
          <p className="muted tool">Tool: <code>{request.tool}</code></p>
          {request.details && <pre className="details">{request.details}</pre>}
        </>
      )}

      {type === "handoff" && (
        <>
          <p className="handoff-msg pre-wrap">{request.summary}</p>
          {request.details && <pre className="details">{request.details}</pre>}
          <p className="muted small-text">Do it on your laptop, then tap Continue. Nothing runs when you tap Continue except Ultron carrying on.</p>
        </>
      )}

      {type === "workflow_start" && (
        <>
          <p className="wf-name pre-wrap">{request.summary}</p>
          {request.details && <pre className="details">{request.details}</pre>}
          <p className="muted small-text">If you run it, Ultron may do the following for this task only, without asking again:</p>
          {(request.grants ?? []).length === 0 ? (
            <p className="muted">It needs no extra permissions.</p>
          ) : (
            <ul className="grants">
              {(request.grants ?? []).map((g, i) => (
                <li key={`${g.tool}-${i}`} className={g.risk}>
                  <div className="grant-head">
                    <strong>{toolLabel(g.tool)}</strong>
                    <RiskChip risk={g.risk} />
                  </div>
                  {g.why && <div className="pre-wrap">{g.why}</div>}
                  {g.actions && g.actions.length > 0 && <div className="mono muted small-text">{g.actions.join(", ")}</div>}
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {sent ? (
        <p className="ok-text" role="status">{sentText} Waiting for your laptop…</p>
      ) : (
        <div className="decision">
          {type === "approve" && (
            <>
              <button type="button" className="btn deny" autoFocus={autoFocus} disabled={disabled} onClick={() => void decide("deny")}>
                Deny
              </button>
              {danger ? (
                <HoldButton label="Approve once" disabled={disabled} onConfirm={() => void decide("approve", "once")} />
              ) : (
                <button type="button" className="btn approve" disabled={disabled} onClick={() => void decide("approve", "once")}>
                  Approve once
                </button>
              )}
              {offerJob && (
                <>
                  <button type="button" className="btn approve-job" disabled={disabled} onClick={() => void decide("approve", "job")}>
                    Approve for this task
                  </button>
                  <p className="muted small-text">Skips asking again for later write actions in this task. Dangerous actions always ask.</p>
                </>
              )}
            </>
          )}
          {type === "handoff" && (
            <>
              <button type="button" className="btn primary" disabled={disabled} onClick={() => void decide("approve")}>
                Continue
              </button>
              <button type="button" className="btn" disabled={disabled} onClick={() => void decide("deny")}>
                Cancel task
              </button>
            </>
          )}
          {type === "workflow_start" && (
            <>
              <button type="button" className="btn deny" autoFocus={autoFocus} disabled={disabled} onClick={() => void decide("deny")}>
                Cancel
              </button>
              {danger ? (
                <HoldButton label="Run workflow" disabled={disabled} onConfirm={() => void decide("approve")} />
              ) : (
                <button type="button" className="btn approve" disabled={disabled} onClick={() => void decide("approve")}>
                  Run workflow
                </button>
              )}
            </>
          )}
        </div>
      )}
      {error && (
        <p className="error-text" role="alert">
          {error} Tap a button again to retry.
        </p>
      )}
    </section>
  );
}
