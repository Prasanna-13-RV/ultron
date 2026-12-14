import { useJobs, useCommandTexts } from "../state/data";
import type { Session } from "../lib/jobService";
import type { JobSummary } from "../lib/jobs";
import { Composer } from "./Composer";
import { InstallHint } from "./InstallHint";
import { StateBadge, formatWhen } from "./common";

function JobRow({ job, text }: { job: JobSummary; text: string | null | undefined }) {
  const needsApproval = job.state === "awaiting_approval";
  const label = text === undefined ? "…" : text === null ? "Command sent from another device" : text;
  return (
    <li>
      <a className={`job-row${needsApproval ? " attention" : ""}`} href={`#/job/${job.id}`}>
        <span className={`job-text${text === null ? " muted" : ""}`}>{label}</span>
        <span className="job-meta">
          {needsApproval && <span className="badge approval-needed">Approval needed</span>}
          <StateBadge state={job.state} />
          <time className="muted">{formatWhen(job.createdAt)}</time>
        </span>
      </a>
    </li>
  );
}

export function Home({ session }: { session: Session }) {
  const { jobs, error } = useJobs(session);
  const texts = useCommandTexts(session, jobs);
  const pending = (jobs ?? []).filter((j) => j.state === "awaiting_approval");

  return (
    <main className="screen">
      {pending.length > 0 && (
        <a className="card banner" href={`#/job/${pending[0]?.id ?? ""}`} role="alert">
          <strong>{pending.length === 1 ? "1 job is waiting for your approval" : `${pending.length} jobs are waiting for your approval`}</strong>
          <span>Review now →</span>
        </a>
      )}
      <Composer session={session} />
      <InstallHint />
      <h2 className="section-title">Latest jobs</h2>
      {error && <p className="error-text" role="alert">{error}</p>}
      {jobs === null && !error && <p className="muted">Loading…</p>}
      {jobs !== null && jobs.length === 0 && <p className="muted">No jobs yet. Send your first command above.</p>}
      <ul className="job-list">
        {(jobs ?? []).map((j) => (
          <JobRow key={j.id} job={j} text={texts.get(j.id)} />
        ))}
      </ul>
    </main>
  );
}
