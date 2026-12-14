import { useAppData } from "../state/app";

export function StatusChip() {
  const { laptop } = useAppData();
  const cls = laptop.kind === "online" ? (laptop.activity === "busy" ? "busy" : "online") : laptop.kind === "unknown" ? "unknown" : "offline";
  return (
    <div className={`chip ${cls}`} role="status" aria-live="polite">
      <span className="dot" aria-hidden="true" />
      {laptop.label}
    </div>
  );
}
