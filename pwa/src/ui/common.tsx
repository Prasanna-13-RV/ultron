import type { DisplayState } from "../lib/jobs";
import { STATE_LABELS } from "../lib/jobs";

export function StateBadge({ state }: { state: DisplayState }) {
  return <span className={`badge ${state}`}>{STATE_LABELS[state]}</span>;
}

export function formatWhen(ms: number, now: number = Date.now()): string {
  if (!ms) return "";
  const d = new Date(ms);
  const sameDay = new Date(now).toDateString() === d.toDateString();
  return sameDay
    ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString([], { month: "short", day: "numeric" }) + " " + d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
