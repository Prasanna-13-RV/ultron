import { useEffect } from "react";
import type { Session } from "../lib/jobService";
import type { Route } from "../state/ui";
import { AppDataProvider, useAppData } from "../state/app";
import { Activity } from "./Activity";
import { Approvals } from "./Approvals";
import { BottomNav } from "./BottomNav";
import { Eye } from "./Eye";
import { Home } from "./Home";
import { JobDetail } from "./JobDetail";
import { Settings, type SettingsActions } from "./Settings";
import { StatusChip } from "./StatusChip";
import { Workflows } from "./Workflows";

export interface ShellProps {
  session: Session;
  device: { label: string; officeId: string; deviceId: string };
  route: Route;
  email: string;
  actions: SettingsActions;
}

/** Layout and screens; reads everything from AppData, so a preview can render it with fixtures. */
export function ShellLayout({ session, device, route, email, actions }: ShellProps) {
  const { pending } = useAppData();
  const key = route.name === "job" ? `job:${route.jobId}` : route.name;
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [key]);

  return (
    <div className="shell">
      <header className="topbar">
        <a className="brand" href="#/" aria-label="ULTRON home">
          <Eye size={34} />
          <span className="brand-text">ULTRON</span>
        </a>
        <StatusChip />
      </header>
      <div className="content">
        {route.name === "home" && <Home session={session} />}
        {route.name === "approvals" && <Approvals session={session} />}
        {route.name === "workflows" && <Workflows session={session} />}
        {route.name === "activity" && <Activity />}
        {route.name === "job" && <JobDetail session={session} jobId={route.jobId} />}
        {route.name === "settings" && <Settings device={device} email={email} actions={actions} />}
      </div>
      <BottomNav route={route} counts={{ approvals: pending.length }} />
    </div>
  );
}

export function Shell(props: ShellProps) {
  return (
    <AppDataProvider session={props.session}>
      <ShellLayout {...props} />
    </AppDataProvider>
  );
}
