import { useRef, useState } from "react";
import { MAX_COMMAND_CHARS, JobInputError, type Mode } from "../lib/jobs";
import { describeFirestoreError, type PreparedJob, type Session } from "../lib/jobService";
import { useServices } from "../state/services";

const STALE_PREPARED_MS = 10 * 60 * 1000;

export function Composer({ session }: { session: Session }) {
  const services = useServices();
  const [text, setText] = useState("");
  const [mode, setMode] = useState<Mode>("auto");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sentId, setSentId] = useState<string | null>(null);
  // Kept across a failed attempt so Retry re-sends the same job id instead of creating a duplicate.
  const prepared = useRef<PreparedJob | null>(null);

  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      let job = prepared.current;
      const reusable =
        job && job.text === text.trim() && job.mode === mode && Date.now() - job.document.createdAt < STALE_PREPARED_MS;
      if (!job || !reusable) {
        job = await services.prepareJob(session, text, mode);
        prepared.current = job;
      }
      await services.sendPreparedJob(session, job);
      prepared.current = null;
      setText("");
      setSentId(job.jobId);
    } catch (e) {
      setError(e instanceof JobInputError ? e.message : describeFirestoreError(e));
    } finally {
      setBusy(false);
    }
  };

  const over = text.length > MAX_COMMAND_CHARS;
  const canSend = !busy && text.trim().length > 0 && !over;

  return (
    <section className="card composer" aria-label="New command">
      <label className="sr-only" htmlFor="command">Command for your laptop</label>
      <textarea
        id="command"
        rows={3}
        placeholder="What should your laptop do?"
        value={text}
        maxLength={MAX_COMMAND_CHARS + 200}
        onChange={(e) => {
          setText(e.target.value);
          setSentId(null);
        }}
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && canSend) void send();
        }}
        disabled={busy}
      />
      <div className="row between">
        <div className="seg" role="radiogroup" aria-label="Model mode">
          <button type="button" role="radio" aria-checked={mode === "auto"} className={mode === "auto" ? "on" : ""} onClick={() => setMode("auto")}>
            Auto
          </button>
          <button type="button" role="radio" aria-checked={mode === "local"} className={mode === "local" ? "on" : ""} onClick={() => setMode("local")}>
            Local
          </button>
        </div>
        <span className={`counter${over ? " bad" : ""}`} aria-live="polite">{text.length}/{MAX_COMMAND_CHARS}</span>
      </div>
      <p className="muted small-text">
        {mode === "auto" ? "Auto: your laptop picks the best model." : "Local only: never uses a cloud model."}
      </p>
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      {sentId && !error && (
        <p className="ok-text" role="status">
          Sent. <a href={`#/job/${sentId}`}>Open task</a>
        </p>
      )}
      <button className="btn primary wide" disabled={!canSend} onClick={() => void send()}>
        {busy ? "Sending…" : error ? "Retry" : "Send to laptop"}
      </button>
    </section>
  );
}
