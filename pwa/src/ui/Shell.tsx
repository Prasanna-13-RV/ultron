import type { Session } from "../lib/jobService";
import { go, type Route } from "../state/ui";
import { Home } from "./Home";
import { JobDetail } from "./JobDetail";
import { Settings } from "./Settings";
import { StatusChip } from "./StatusChip";

interface Props {
  session: Session;
  device: { label: string; officeId: string; deviceId: string };
  route: Route;
  email: string;
}

export function Shell({ session, device, route, email }: Props) {
  return (
    <div className="shell">
      <header className="topbar">
        <a className="brand" href="#/" aria-label="ULTRON home">
          <span className="logo small" aria-hidden="true">U</span>
          <span className="brand-text">ULTRON</span>
        </a>
        <StatusChip officeId={session.officeId} />
        <button className="icon-btn" aria-label="Settings" onClick={() => go("/settings")}>
          <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
            <path fill="currentColor" d="M19.4 13a7.7 7.7 0 0 0 0-2l2-1.6a.5.5 0 0 0 .1-.6l-1.9-3.3a.5.5 0 0 0-.6-.2l-2.4 1a7.4 7.4 0 0 0-1.7-1l-.4-2.5a.5.5 0 0 0-.5-.4h-3.8a.5.5 0 0 0-.5.4l-.4 2.5a7.4 7.4 0 0 0-1.7 1l-2.4-1a.5.5 0 0 0-.6.2L2.6 8.8a.5.5 0 0 0 .1.6l2 1.6a7.7 7.7 0 0 0 0 2l-2 1.6a.5.5 0 0 0-.1.6l1.9 3.3c.1.2.4.3.6.2l2.4-1c.5.4 1.1.7 1.7 1l.4 2.5c0 .2.2.4.5.4h3.8c.3 0 .5-.2.5-.4l.4-2.5c.6-.3 1.2-.6 1.7-1l2.4 1c.2.1.5 0 .6-.2l1.9-3.3a.5.5 0 0 0-.1-.6ZM12 15.5A3.5 3.5 0 1 1 12 8.5a3.5 3.5 0 0 1 0 7Z" />
          </svg>
        </button>
      </header>
      <div className="content">
        {route.name === "home" && <Home session={session} />}
        {route.name === "job" && <JobDetail session={session} jobId={route.jobId} />}
        {route.name === "settings" && <Settings device={device} email={email} />}
      </div>
    </div>
  );
}
