// Laptop presence from status/laptop (PROTOCOL section 2: offline when the heartbeat is older than 45 s).
import { HEARTBEAT_STALE_MS } from "./jobs";

export interface RawStatus {
  heartbeatAt: number | null;
  state: string;
  coreConnected: boolean | null;
  queueDepth: number | null;
}

export type LaptopStatus =
  | { kind: "unknown"; label: string }
  | { kind: "offline"; label: string }
  | { kind: "core_down"; label: string }
  | { kind: "online"; label: string; activity: "busy" | "idle" | "stopping" };

/** `data` is the status document data with `heartbeatAt` already converted to ms (or null). */
export function parseStatus(data: Record<string, unknown> | undefined, toMillis: (v: unknown) => number | null): RawStatus | null {
  if (!data) return null;
  return {
    heartbeatAt: toMillis(data.heartbeatAt),
    state: typeof data.state === "string" ? data.state : "",
    coreConnected: typeof data.coreConnected === "boolean" ? data.coreConnected : null,
    queueDepth: typeof data.queueDepth === "number" ? data.queueDepth : null,
  };
}

export function computeLaptopStatus(status: RawStatus | null | undefined, now: number): LaptopStatus {
  if (status === undefined) return { kind: "unknown", label: "Checking laptop…" };
  if (status === null || status.heartbeatAt === null) return { kind: "offline", label: "offline — jobs will wait" };
  // A heartbeat in the future (phone clock behind) counts as fresh; only a stale one means offline.
  if (now - status.heartbeatAt >= HEARTBEAT_STALE_MS) return { kind: "offline", label: "offline — jobs will wait" };
  if (status.coreConnected === false) return { kind: "core_down", label: "core not connected" };
  const activity = status.state === "busy" ? "busy" : status.state === "stopping" ? "stopping" : "idle";
  return { kind: "online", label: `online · ${activity}`, activity };
}
