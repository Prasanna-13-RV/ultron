import { useLaptopStatus } from "../state/data";
import { useNow } from "../state/ui";
import { computeLaptopStatus } from "../lib/status";

export function StatusChip({ officeId }: { officeId: string }) {
  const { status, error } = useLaptopStatus(officeId);
  // Re-evaluated on a timer: a laptop that stops sending heartbeats must turn offline without a new snapshot.
  const now = useNow(5000);
  const view = error ? { kind: "unknown" as const, label: "status unavailable" } : computeLaptopStatus(status, now);
  const cls =
    view.kind === "online" ? (view.activity === "busy" ? "busy" : "online") : view.kind === "unknown" ? "unknown" : "offline";
  return (
    <div className={`chip ${cls}`} role="status" aria-live="polite" title={error ?? undefined}>
      <span className="dot" aria-hidden="true" />
      {view.label}
    </div>
  );
}
