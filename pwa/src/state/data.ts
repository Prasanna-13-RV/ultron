import { useEffect, useRef, useState } from "react";
import {
  decodeEvents,
  decodeResponse,
  resolveCommandInfo,
  type CommandInfo,
  type DecodedEvent,
  type JobSummary,
  type RawEvent,
  type ResponseDecision,
} from "../lib/jobs";
import {
  describeFirestoreError,
  subscribeEvents,
  subscribeJob,
  subscribeJobs,
  subscribeResponses,
  subscribeStatus,
  type Session,
} from "../lib/jobService";
import type { RawStatus } from "../lib/status";
import { getCommands, type StoredCommand } from "../lib/store";
import type { JobFeed } from "../lib/inbox";

/** undefined = not loaded yet, null = document does not exist */
export function useLaptopStatus(officeId: string): { status: RawStatus | null | undefined; error: string | null } {
  const [status, setStatus] = useState<RawStatus | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setStatus(undefined);
    return subscribeStatus(
      officeId,
      (s) => {
        setStatus(s);
        setError(null);
      },
      (e) => setError(describeFirestoreError(e)),
    );
  }, [officeId]);
  return { status, error };
}

export function useJobs(session: Session): { jobs: JobSummary[] | null; error: string | null } {
  const [jobs, setJobs] = useState<JobSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    return subscribeJobs(
      session.officeId,
      (j) => {
        setJobs(j);
        setError(null);
      },
      (e) => setError(describeFirestoreError(e)),
    );
  }, [session.officeId]);
  return { jobs, error };
}

/** jobId -> command (null = sent from another device / unreadable). Missing key = still resolving. */
export function useCommands(session: Session, jobs: JobSummary[] | null): Map<string, CommandInfo | null> {
  const [texts, setTexts] = useState<Map<string, CommandInfo | null>>(new Map());
  const cache = useRef<Map<string, CommandInfo | null>>(new Map());
  useEffect(() => {
    if (!jobs) return;
    let cancelled = false;
    (async () => {
      let remembered = new Map<string, StoredCommand>();
      try {
        remembered = await getCommands();
      } catch {
        /* storage unavailable: fall back to decrypting our own job envelopes */
      }
      for (const job of jobs) {
        const cached = cache.current.get(job.id);
        if (cached !== undefined && cached !== null) continue;
        cache.current.set(job.id, await resolveCommandInfo(job, remembered.get(job.id), session.deviceId, session.keys));
      }
      if (!cancelled) setTexts(new Map(cache.current));
    })();
    return () => {
      cancelled = true;
    };
  }, [jobs, session]);
  return texts;
}

export interface JobDetailData {
  job: JobSummary | null | undefined;
  events: DecodedEvent[];
  responses: Map<string, ResponseDecision>;
  error: string | null;
}

export function useJobDetail(session: Session, jobId: string): JobDetailData {
  const [job, setJob] = useState<JobSummary | null | undefined>(undefined);
  const [rawEvents, setRawEvents] = useState<RawEvent[]>([]);
  const [events, setEvents] = useState<DecodedEvent[]>([]);
  const [responses, setResponses] = useState<Map<string, ResponseDecision>>(new Map());
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setJob(undefined);
    setRawEvents([]);
    setEvents([]);
    setResponses(new Map());
    const onError = (e: unknown) => setError(describeFirestoreError(e));
    const un = [
      subscribeJob(session.officeId, jobId, (j) => { setJob(j); setError(null); }, onError),
      subscribeEvents(session.officeId, jobId, setRawEvents, onError),
      subscribeResponses(
        session.officeId,
        jobId,
        (list) => {
          void Promise.all(
            list.map(async (r) => [r.approvalId, await decodeResponse(r.approvalId, r.env, { deviceId: session.deviceId, jobId, keys: session.keys })] as const),
          ).then((entries) => setResponses(new Map(entries)));
        },
        onError,
      ),
    ];
    return () => un.forEach((u) => u());
  }, [session, jobId]);

  useEffect(() => {
    let cancelled = false;
    void decodeEvents(rawEvents, { deviceId: session.deviceId, jobId, keys: session.keys }).then((d) => {
      if (!cancelled) setEvents(d);
    });
    return () => {
      cancelled = true;
    };
  }, [rawEvents, session, jobId]);

  return { job, events, responses, error };
}

const MAX_RETAINED_FEEDS = 30;

/**
 * Live events + our answers for a set of jobs. Subscriptions follow `ids`; when a job leaves the set its
 * subscription is closed but what was decoded stays (the approvals history needs it) up to a small bound.
 */
export function useJobFeeds(session: Session, ids: readonly string[]): ReadonlyMap<string, JobFeed> {
  const [feeds, setFeeds] = useState<ReadonlyMap<string, JobFeed>>(new Map());
  const subs = useRef<Map<string, () => void>>(new Map());
  const key = ids.join(",");

  useEffect(() => {
    const want = new Set(ids);
    for (const [id, stop] of subs.current) {
      if (!want.has(id)) {
        stop();
        subs.current.delete(id);
      }
    }
    for (const jobId of want) {
      if (subs.current.has(jobId)) continue;
      let alive = true;
      let raws: RawEvent[] = [];
      let seqNo = 0;
      const patch = (p: Partial<JobFeed>) =>
        setFeeds((prev) => {
          const next = new Map(prev);
          const cur = next.get(jobId) ?? { events: [], responses: new Map() };
          next.delete(jobId);
          next.set(jobId, { ...cur, ...p });
          while (next.size > MAX_RETAINED_FEEDS) {
            const oldest = next.keys().next().value;
            if (oldest === undefined || oldest === jobId) break;
            next.delete(oldest);
          }
          return next;
        });
      const ctx = { deviceId: session.deviceId, jobId, keys: session.keys };
      const onError = () => undefined; // the jobs list already surfaces connection errors
      const un = [
        subscribeEvents(
          session.officeId,
          jobId,
          (r) => {
            raws = r;
            const mine = ++seqNo;
            void decodeEvents(raws, ctx).then((events) => {
              if (alive && mine === seqNo) patch({ events });
            });
          },
          onError,
        ),
        subscribeResponses(
          session.officeId,
          jobId,
          (list) => {
            void Promise.all(list.map(async (r) => [r.approvalId, await decodeResponse(r.approvalId, r.env, ctx)] as const)).then((entries) => {
              if (alive) patch({ responses: new Map(entries) });
            });
          },
          onError,
        ),
      ];
      subs.current.set(jobId, () => {
        alive = false;
        un.forEach((u) => u());
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, session]);

  useEffect(
    () => () => {
      subs.current.forEach((stop) => stop());
      subs.current.clear();
    },
    [],
  );

  return feeds;
}
