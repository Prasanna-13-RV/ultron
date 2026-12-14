import { useAppData } from "../state/app";
import { EmptyState, ErrorNote, formatWhen, SkeletonCards, StateBadge } from "./common";
import { Icon } from "./icons";

const KIND_ICON = { progress: "activity", tool: "tool", result: "check", error: "danger", unverified: "lock" } as const;

export function Activity() {
  const { activity, activityReady, jobsError } = useAppData();
  return (
    <main className="screen">
      <h1>Activity</h1>
      <p className="muted small-text">What Ultron did in your latest tasks, newest first.</p>
      {jobsError && <ErrorNote>{jobsError}</ErrorNote>}
      {!activityReady && !jobsError && <SkeletonCards count={3} tall />}
      {activityReady && activity.length === 0 && (
        <EmptyState icon="activity" title="No activity yet">Progress, tool use and results from your recent tasks will show here.</EmptyState>
      )}
      {activity.map((g) => (
        <section key={g.jobId} className="card activity-group" aria-label={g.title}>
          <a className="group-head" href={`#/job/${g.jobId}`}>
            <span className="group-title pre-wrap">{g.title}</span>
            <span className="group-meta">
              <StateBadge state={g.state} />
              <Icon name="chevron" size={16} />
            </span>
          </a>
          <ol className="feed">
            {g.entries.map((e) => (
              <li key={e.key} className={`feed-item ${e.kind}${e.status ? ` ${e.status}` : ""}`}>
                <span className="feed-ico" aria-hidden="true">
                  <Icon name={KIND_ICON[e.kind]} size={15} />
                </span>
                <div className="feed-body">
                  <span className="feed-kind muted small-text">
                    {e.kind === "result" ? (e.status === "done" ? "Result" : e.status === "failed" ? "Failed" : "Cancelled") : e.kind === "tool" ? "Tool" : e.kind === "error" ? "Error" : e.kind === "unverified" ? "Not verified" : "Progress"}
                    {" · "}
                    <time>{formatWhen(e.at)}</time>
                  </span>
                  <div className={`feed-text pre-wrap${e.kind === "tool" ? " mono" : ""}`}>{e.text}</div>
                </div>
              </li>
            ))}
          </ol>
        </section>
      ))}
    </main>
  );
}
