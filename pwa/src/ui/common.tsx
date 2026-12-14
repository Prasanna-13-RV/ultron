import type { ReactNode } from "react";
import type { DisplayState } from "../lib/jobs";
import { STATE_LABELS } from "../lib/jobs";
import { Icon } from "./icons";

export function StateBadge({ state }: { state: DisplayState }) {
  return (
    <span className={`badge ${state}`}>
      <span className="b-dot" aria-hidden="true" />
      {STATE_LABELS[state]}
    </span>
  );
}

export function formatWhen(ms: number, now: number = Date.now()): string {
  if (!ms) return "";
  const d = new Date(ms);
  const sameDay = new Date(now).toDateString() === d.toDateString();
  return sameDay
    ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString([], { month: "short", day: "numeric" }) + " " + d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function formatAgo(ms: number, now: number): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 10) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  return `${Math.floor(s / 3600)} h ago`;
}

export function NeedsYou({ label = "Needs you" }: { label?: string }) {
  return (
    <span className="chip-needs">
      <Icon name="hand" size={13} />
      {label}
    </span>
  );
}

export function RiskChip({ risk }: { risk: "write" | "danger" }) {
  return (
    <span className={`risk ${risk}`}>
      <Icon name={risk === "danger" ? "danger" : "write"} size={13} />
      {risk === "danger" ? "DANGER" : "WRITE"}
    </span>
  );
}

export function EmptyState({ icon, title, children, action }: { icon: string; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <span className="empty-ico" aria-hidden="true">
        <Icon name={icon} size={26} />
      </span>
      <h2>{title}</h2>
      {children && <p className="muted">{children}</p>}
      {action}
    </div>
  );
}

export function ErrorNote({ children }: { children: ReactNode }) {
  return (
    <p className="error-text" role="alert">
      {children}
    </p>
  );
}

/** Placeholder rows with the same height as the real ones, so nothing jumps when data arrives. */
export function SkeletonCards({ count = 3, tall = false }: { count?: number; tall?: boolean }) {
  return (
    <div className="skel-list" aria-busy="true" aria-label="Loading">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className={`skel card${tall ? " tall" : ""}`} />
      ))}
    </div>
  );
}
