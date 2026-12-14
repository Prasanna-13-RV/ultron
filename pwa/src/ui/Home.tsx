import type { Session } from "../lib/jobService";
import type { JobSummary } from "../lib/jobs";
import { useAppData } from "../state/app";
import { Composer } from "./Composer";
import { InstallHint } from "./InstallHint";
import { EmptyState, ErrorNote, formatAgo, formatWhen, NeedsYou, SkeletonCards, StateBadge } from "./common";
import { Icon } from "./icons";

const HOME_LIMIT = 12;

function LaptopCard() {
  const { laptop, rawStatus, now, snapshot } = useAppData();
  const heartbeat = rawStatus?.heartbeatAt ?? null;
  const queued = rawStatus?.queueDepth ?? 0;
  let title = "Checking laptop…";
  let sub = "";
  let tone = "unknown";
  switch (laptop.kind) {
    case "online":
      tone = laptop.activity === "busy" ? "busy" : "online";
      title = laptop.activity === "busy" ? "Laptop online · working" : laptop.activity === "stopping" ? "Laptop online · stopping" : "Laptop online";
      sub = laptop.activity === "busy" ? "Ultron is running a task." : "Ready for your next task.";
      break;
    case "core_down":
      tone = "offline";
      title = "Ultron is not running";
      sub = "The laptop is on, but the Ultron core is not connected.";
      break;
    case "offline":
      tone = "offline";
      title = "Laptop offline";
      sub = "Tasks you send will wait until it is back.";
      break;
    case "unknown":
      break;
  }
  return (
    <section className={`card laptop-card ${tone}`} aria-label="Laptop status">
      <span className="laptop-ico" aria-hidden="true">
        <Icon name="laptop" size={24} />
      </span>
      <div className="laptop-text">
        <strong>{title}</strong>
        <span className="muted small-text">
          {sub}
          {queued > 0 && laptop.kind === "online" ? ` ${queued} queued.` : ""}
          {heartbeat && laptop.kind !== "unknown" ? ` Seen ${formatAgo(heartbeat, now)}.` : ""}
        </span>
      </div>
      <span className="status-dot" aria-hidden="true" />
      {snapshot.data?.paused === true && (
        <a className="paused-banner" href="#/settings">
          <Icon name="pause" size={16} /> Ultron is paused — no new tasks start. Resume in Settings.
        </a>
      )}
    </section>
  );
}

function TaskCard({ job }: { job: JobSummary }) {
  const { commands } = useAppData();
  const info = commands.get(job.id);
  const needs = job.state === "awaiting_approval";
  const label = info === undefined ? "…" : info === null ? "Task sent from another device" : info.text;
  return (
    <li>
      <a className={`job-card${needs ? " attention" : ""}`} href={`#/job/${job.id}`}>
        <span className={`job-text${info === null ? " muted" : ""}`}>{label}</span>
        <span className="job-meta">
          <StateBadge state={job.state} />
          {needs && <NeedsYou />}
          <time className="muted">{formatWhen(job.createdAt)}</time>
        </span>
      </a>
    </li>
  );
}

export function Home({ session }: { session: Session }) {
  const { tasks, jobsError, pending } = useAppData();

  return (
    <main className="screen">
      <LaptopCard />
      {pending.length > 0 && (
        <a className="card banner" href="#/approvals" role="alert">
          <span>
            <strong>{pending.length === 1 ? "1 request is waiting for you" : `${pending.length} requests are waiting for you`}</strong>
            <span className="muted small-text">Ultron pauses until you decide.</span>
          </span>
          <span className="banner-go">Review <Icon name="chevron" size={16} /></span>
        </a>
      )}
      <Composer session={session} />
      <InstallHint />
      <h2 className="section-title">Tasks</h2>
      {jobsError && <ErrorNote>{jobsError}</ErrorNote>}
      {tasks === null && !jobsError && <SkeletonCards count={3} />}
      {tasks !== null && tasks.length === 0 && (
        <EmptyState icon="home" title="No tasks yet">Send your first command above. Running and recent tasks appear here.</EmptyState>
      )}
      <ul className="job-list">
        {(tasks ?? []).slice(0, HOME_LIMIT).map((j) => (
          <TaskCard key={j.id} job={j} />
        ))}
      </ul>
    </main>
  );
}
