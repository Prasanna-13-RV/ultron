import { useEffect, useRef, useState } from "react";
import {
  decodeEvents,
  decodeResponse,
  resolveCommandText,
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

/** jobId -> command text (null = sent from another device / unreadable). Missing key = still resolving. */
export function useCommandTexts(session: Session, jobs: JobSummary[] | null): Map<string, string | null> {
  const [texts, setTexts] = useState<Map<string, string | null>>(new Map());
  const cache = useRef<Map<string, string | null>>(new Map());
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
        cache.current.set(job.id, await resolveCommandText(job, remembered.get(job.id), session.deviceId, session.keys));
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
