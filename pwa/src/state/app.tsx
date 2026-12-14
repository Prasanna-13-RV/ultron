import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Session } from "../lib/jobService";
import type { CommandInfo, JobSummary } from "../lib/jobs";
import {
  buildActivity,
  buildInbox,
  describeTitle,
  recentTaskIds,
  visibleJobs,
  type ActivityGroup,
  type HistoryItem,
  type PendingItem,
} from "../lib/inbox";
import {
  cacheGet,
  cacheSet,
  clearLegacyLaptop,
  controlPause,
  controlResume,
  controlSnapshot,
  isLegacyLaptop,
  markLegacyLaptop,
  parseSnapshot,
  SNAPSHOT_TTL_MS,
  type ControlOutcome,
  type Snapshot,
} from "../lib/control";
import { computeLaptopStatus, type LaptopStatus, type RawStatus } from "../lib/status";
import { useCommands, useJobFeeds, useJobs, useLaptopStatus } from "./data";
import { useServices } from "./services";
import { useNow } from "./ui";

export interface SnapshotState {
  phase: "idle" | "loading" | "ready" | "update_laptop" | "error";
  data: Snapshot | null;
  error: string | null;
}

export interface AppData {
  now: number;
  jobsError: string | null;
  /** Visible tasks, newest first. null while loading. */
  tasks: JobSummary[] | null;
  commands: ReadonlyMap<string, CommandInfo | null>;
  titleOf: (jobId: string) => string;
  pending: PendingItem[];
  history: HistoryItem[];
  activity: ActivityGroup[];
  /** false until the first jobs snapshot and the recent feeds were read */
  activityReady: boolean;
  rawStatus: RawStatus | null | undefined;
  statusError: string | null;
  laptop: LaptopStatus;
  snapshot: SnapshotState;
  refreshSnapshot: (force?: boolean) => Promise<void>;
  setPaused: (paused: boolean) => Promise<ControlOutcome>;
}

export const AppDataContext = createContext<AppData | null>(null);

export function useAppData(): AppData {
  const v = useContext(AppDataContext);
  if (!v) throw new Error("AppDataProvider missing");
  return v;
}

const IDLE_SNAPSHOT: SnapshotState = { phase: "idle", data: null, error: null };

export function AppDataProvider({ session, children }: { session: Session; children: ReactNode }) {
  const services = useServices();
  const now = useNow(1000);
  const { jobs, error: jobsError } = useJobs(session);
  const commands = useCommands(session, jobs);
  const { status: rawStatus, error: statusError } = useLaptopStatus(session.officeId);

  const tasks = useMemo(() => {
    if (jobs === null || !jobs.every((j) => commands.has(j.id))) return null;
    return visibleJobs(jobs, commands);
  }, [jobs, commands]);

  const recentIds = useMemo(() => (jobs ? recentTaskIds(jobs, commands) : []), [jobs, commands]);
  const awaitingIds = useMemo(() => (jobs ?? []).filter((j) => j.state === "awaiting_approval").map((j) => j.id), [jobs]);
  const feedIds = useMemo(() => [...new Set([...awaitingIds, ...recentIds])], [awaitingIds, recentIds]);
  const feeds = useJobFeeds(session, feedIds);

  const titleOf = useCallback((id: string) => describeTitle(commands.get(id)), [commands]);

  const { pending, history } = useMemo(
    () =>
      buildInbox(
        (jobs ?? []).filter((j) => feeds.has(j.id)).map((job) => ({ job, title: describeTitle(commands.get(job.id)), feed: feeds.get(job.id)! })),
        now,
      ),
    [jobs, feeds, commands, now],
  );

  const activity = useMemo(
    () =>
      buildActivity(
        (jobs ?? [])
          .filter((j) => recentIds.includes(j.id) && feeds.has(j.id))
          .map((job) => ({ job, title: describeTitle(commands.get(job.id)), feed: feeds.get(job.id)! })),
      ),
    [jobs, recentIds, feeds, commands],
  );
  const activityReady = jobs !== null && tasks !== null && recentIds.every((id) => feeds.has(id));

  const laptop = useMemo(
    () => (statusError ? ({ kind: "unknown", label: "status unavailable" } as LaptopStatus) : computeLaptopStatus(rawStatus, now)),
    [rawStatus, statusError, now],
  );
  const laptopOnline = laptop.kind === "online";
  const onlineRef = useRef(laptopOnline);
  onlineRef.current = laptopOnline;

  const [snapshot, setSnapshot] = useState<SnapshotState>(IDLE_SNAPSHOT);
  const inflight = useRef<Promise<void> | null>(null);

  const refreshSnapshot = useCallback(
    async (force = false) => {
      const t = Date.now();
      if (!force) {
        const hit = cacheGet<Snapshot>("snapshot", SNAPSHOT_TTL_MS, t);
        if (hit) {
          setSnapshot({ phase: "ready", data: hit, error: null });
          return;
        }
        if (isLegacyLaptop(t)) {
          setSnapshot({ phase: "update_laptop", data: null, error: null });
          return;
        }
      }
      if (!onlineRef.current) {
        setSnapshot((s) => ({ phase: "error", data: s.data, error: "Your laptop is offline, so its state cannot be read." }));
        return;
      }
      if (inflight.current) return inflight.current;
      setSnapshot((s) => ({ ...s, phase: "loading", error: null }));
      const p = services.runControl(session, controlSnapshot()).then((o) => {
        inflight.current = null;
        if (o.kind === "ok") {
          const data = parseSnapshot(o.data, Date.now());
          cacheSet("snapshot", data, Date.now());
          clearLegacyLaptop();
          setSnapshot({ phase: "ready", data, error: null });
        } else if (o.kind === "update_laptop") {
          markLegacyLaptop(Date.now());
          setSnapshot({ phase: "update_laptop", data: null, error: null });
        } else {
          setSnapshot((s) => ({ phase: "error", data: s.data, error: o.kind === "timeout" ? "The laptop did not answer in time." : o.message }));
        }
      });
      inflight.current = p;
      return p;
    },
    [services, session],
  );

  const setPaused = useCallback(
    async (paused: boolean): Promise<ControlOutcome> => {
      const o = await services.runControl(session, paused ? controlPause() : controlResume());
      if (o.kind === "ok") {
        const parsed = parseSnapshot(o.data, Date.now());
        setSnapshot((s) => {
          const data: Snapshot = { ...(s.data ?? parsed), ...parsed, paused: parsed.paused ?? paused, voice: parsed.voice ?? s.data?.voice ?? null, models: parsed.models ?? s.data?.models ?? null, version: parsed.version ?? s.data?.version ?? null };
          cacheSet("snapshot", data, Date.now());
          return { phase: "ready", data, error: null };
        });
      } else if (o.kind === "update_laptop") {
        markLegacyLaptop(Date.now());
      }
      return o;
    },
    [services, session],
  );

  useEffect(() => {
    document.title = pending.length > 0 ? `(${pending.length}) ULTRON` : "ULTRON";
  }, [pending.length]);

  const value = useMemo<AppData>(
    () => ({ now, jobsError, tasks, commands, titleOf, pending, history, activity, activityReady, rawStatus, statusError, laptop, snapshot, refreshSnapshot, setPaused }),
    [now, jobsError, tasks, commands, titleOf, pending, history, activity, activityReady, rawStatus, statusError, laptop, snapshot, refreshSnapshot, setPaused],
  );
  return <AppDataContext.Provider value={value}>{children}</AppDataContext.Provider>;
}
