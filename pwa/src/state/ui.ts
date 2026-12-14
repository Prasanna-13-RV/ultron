import { useEffect, useState } from "react";

export type Route = { name: "home" } | { name: "job"; jobId: string } | { name: "settings" };

export function parseRoute(hash: string): Route {
  const m = /^#\/job\/([A-Za-z0-9_-]{8,64})\/?$/.exec(hash);
  if (m && m[1]) return { name: "job", jobId: m[1] };
  if (/^#\/settings\/?$/.test(hash)) return { name: "settings" };
  return { name: "home" };
}

export function useRoute(): Route {
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const on = () => setHash(window.location.hash);
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return parseRoute(hash);
}

export function go(path: string): void {
  window.location.hash = path;
}

/** Re-renders every `ms`; returns Date.now(). Used for countdowns and the heartbeat age. */
export function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}
