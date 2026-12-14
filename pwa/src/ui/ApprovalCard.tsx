import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { describeFirestoreError, sendApproval, type Session } from "../lib/jobService";
import { formatCountdown, type ApprovalView, type Decision } from "../lib/jobs";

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

export function ApprovalCard({ view, jobId, session, now }: { view: ApprovalView; jobId: string; session: Session; now: number }) {
  const { request } = view;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<Decision | null>(null);

  const decide = async (decision: Decision) => {
    if (busy || sent) return;
    setBusy(true);
    setError(null);
    try {
      await sendApproval(session, jobId, request.approvalId, decision);
      setSent(decision);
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
        <strong>{d === "approve" ? "You approved this action." : d === "deny" ? "You denied this action." : "You answered this request."}</strong>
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

  const remaining = request.expiresAt - now;
  const danger = request.risk === "danger";
  const disabled = busy || sent !== null;

  return (
    <section className={`card approval ${request.risk}`} role="alertdialog" aria-label="Approval needed" aria-describedby="approval-summary">
      <div className="approval-head">
        <span className={`risk ${request.risk}`}>{danger ? "DANGER" : "WRITE"}</span>
        <span className="countdown" aria-label="Time left to decide">Expires in {formatCountdown(remaining)}</span>
      </div>
      <h2 id="approval-summary">{request.summary}</h2>
      <p className="muted tool">Tool: <code>{request.tool}</code></p>
      {request.details && <pre className="details">{request.details}</pre>}
      {sent ? (
        <p className="ok-text" role="status">Decision sent: {sent === "approve" ? "approved" : "denied"}. Waiting for your laptop…</p>
      ) : (
        <div className="decision">
          <button type="button" className="btn deny" disabled={disabled} onClick={() => void decide("deny")}>
            Deny
          </button>
          {danger ? (
            <HoldButton label="Approve" disabled={disabled} onConfirm={() => void decide("approve")} />
          ) : (
            <button type="button" className="btn approve" disabled={disabled} onClick={() => void decide("approve")}>
              Approve
            </button>
          )}
        </div>
      )}
      {error && (
        <p className="error-text" role="alert">
          {error} Tap Deny or Approve again to retry.
        </p>
      )}
    </section>
  );
}
