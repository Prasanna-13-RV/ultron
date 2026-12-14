// Hash routes and bottom-navigation helpers. Pure: no React.
export type NavId = "home" | "approvals" | "workflows" | "activity" | "settings";

export type Route =
  | { name: NavId }
  | { name: "job"; jobId: string };

export function parseRoute(hash: string): Route {
  const m = /^#\/job\/([A-Za-z0-9_-]{8,64})\/?$/.exec(hash);
  if (m && m[1]) return { name: "job", jobId: m[1] };
  if (/^#\/settings\/?$/.test(hash)) return { name: "settings" };
  if (/^#\/approvals\/?$/.test(hash)) return { name: "approvals" };
  if (/^#\/workflows\/?$/.test(hash)) return { name: "workflows" };
  if (/^#\/activity\/?$/.test(hash)) return { name: "activity" };
  return { name: "home" };
}

export interface NavItem {
  id: NavId;
  label: string;
  href: string;
}

export const NAV_ITEMS: readonly NavItem[] = [
  { id: "home", label: "Home", href: "#/" },
  { id: "approvals", label: "Approvals", href: "#/approvals" },
  { id: "workflows", label: "Workflows", href: "#/workflows" },
  { id: "activity", label: "Activity", href: "#/activity" },
  { id: "settings", label: "Settings", href: "#/settings" },
];

/** A job page belongs to Home in the navigation. */
export function activeNav(route: Route): NavId {
  return route.name === "job" ? "home" : route.name;
}

export function formatBadge(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "";
  return count > 9 ? "9+" : String(Math.floor(count));
}

export function navLabel(item: NavItem, counts: Partial<Record<NavId, number>>): string {
  const n = counts[item.id] ?? 0;
  if (item.id === "approvals" && n > 0) return `${item.label}, ${n} waiting`;
  return item.label;
}
