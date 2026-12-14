import { useEffect, useState } from "react";
import { parseRoute, type Route } from "../lib/nav";

export { parseRoute, type Route };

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
