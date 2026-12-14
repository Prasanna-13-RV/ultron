import type { ReactElement } from "react";

// One small stroke-icon set, inline so nothing is fetched. All icons are decorative: the parent supplies the label.
const PATHS: Record<string, ReactElement> = {
  home: <path d="M3.5 11.2 12 4l8.5 7.2V19a1.5 1.5 0 0 1-1.5 1.5h-4v-5.5H9v5.5H5A1.5 1.5 0 0 1 3.5 19z" />,
  approvals: (
    <>
      <path d="M12 3.2 19.5 6v5.6c0 4.5-3.1 7.6-7.5 9.2-4.4-1.6-7.5-4.7-7.5-9.2V6z" />
      <path d="m8.6 12.2 2.4 2.4 4.4-4.9" />
    </>
  ),
  workflows: (
    <>
      <rect x="3.5" y="4" width="6.5" height="5.5" rx="1.4" />
      <rect x="14" y="14.5" width="6.5" height="5.5" rx="1.4" />
      <path d="M10 6.8h2.5a2 2 0 0 1 2 2v5.7" />
    </>
  ),
  activity: <path d="M3 12.5h4l2.6-7 4.6 13 2.6-6H21" />,
  settings: (
    <>
      <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
      <circle cx="15" cy="7" r="2" />
      <circle cx="9" cy="17" r="2" />
    </>
  ),
  write: <path d="m4 20 1-4.2L16.6 4.2a1.6 1.6 0 0 1 2.2 0l1 1a1.6 1.6 0 0 1 0 2.2L8.2 19zM14.5 6.3l3.2 3.2" />,
  danger: (
    <>
      <path d="M12 3.6 21.4 20H2.6z" />
      <path d="M12 10v4.4M12 17.4v.1" />
    </>
  ),
  hand: <path d="M8 12V6.5a1.5 1.5 0 0 1 3 0V11m0-5.5v-1a1.5 1.5 0 0 1 3 0V11m0-4.5a1.5 1.5 0 0 1 3 0V14m-9-2-1.8-1.8a1.5 1.5 0 0 0-2.2 2L8 17.5A5.5 5.5 0 0 0 12 20h1.5a5 5 0 0 0 5-5v-4" />,
  play: <path d="M7 4.8v14.4L19 12z" />,
  pause: <path d="M8 5v14M16 5v14" />,
  table: (
    <>
      <rect x="3.5" y="5" width="17" height="14" rx="2" />
      <path d="M3.5 10h17M3.5 14.5h17M9.5 5v14" />
    </>
  ),
  globe: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M3.5 12h17M12 3.5c2.6 2.4 2.6 14.6 0 17M12 3.5c-2.6 2.4-2.6 14.6 0 17" />
    </>
  ),
  mail: (
    <>
      <rect x="3.5" y="5.5" width="17" height="13" rx="2" />
      <path d="m4 7 8 6 8-6" />
    </>
  ),
  file: (
    <>
      <path d="M6 3.5h7.5L19 9v10.5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1z" />
      <path d="M13.5 3.5V9H19" />
    </>
  ),
  chart: <path d="M4.5 19.5v-6M10 19.5V9M15.5 19.5v-9M20.5 19.5V5M3 19.5h18" />,
  tool: <path d="M14.5 6.2a4 4 0 0 0 4.9 4.9L20.5 12 12 20.5a2.1 2.1 0 0 1-3-3L17.5 9.1zM6.5 18.2v.1" />,
  clock: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7v5l3.2 2" />
    </>
  ),
  refresh: <path d="M19.5 12a7.5 7.5 0 1 1-2.4-5.5M19.5 4v4.5H15" />,
  trash: <path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l.8 12.5h9.4L17.5 7M10 11v5M14 11v5" />,
  plus: <path d="M12 5v14M5 12h14" />,
  close: <path d="m6 6 12 12M18 6 6 18" />,
  check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  more: <path d="M12 6v.1M12 12v.1M12 18v.1" />,
  chevron: <path d="m9 5 7 7-7 7" />,
  laptop: (
    <>
      <rect x="5" y="5" width="14" height="10" rx="1.6" />
      <path d="M2.5 19h19" />
    </>
  ),
  mic: (
    <>
      <rect x="9" y="3.5" width="6" height="11" rx="3" />
      <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v2.5" />
    </>
  ),
  list: <path d="M8 6.5h12M8 12h12M8 17.5h12M4 6.5v.1M4 12v.1M4 17.5v.1" />,
  info: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11v5M12 8v.1" />
    </>
  ),
  lock: (
    <>
      <rect x="5" y="10.5" width="14" height="9.5" rx="2" />
      <path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" />
    </>
  ),
};

export type IconName = keyof typeof PATHS | string;

export function Icon({ name, size = 22, className }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {PATHS[name] ?? PATHS.tool}
    </svg>
  );
}
