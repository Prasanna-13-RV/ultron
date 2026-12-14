import { useId } from "react";

/** The ULTRON mark: a red glowing eye in a dark metal housing. The pulse is CSS and stops for reduced motion. */
export function Eye({ size = 34, tone = "brand", className = "" }: { size?: number; tone?: "brand" | "dim"; className?: string }) {
  const uid = useId().replace(/:/g, "");
  return (
    <svg
      className={`eye ${tone === "dim" ? "dim" : ""} ${className}`.trim()}
      viewBox="0 0 64 64"
      width={size}
      height={size}
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <radialGradient id={`h${uid}`} cx="50%" cy="38%" r="75%">
          <stop offset="0" stopColor="#2a2f36" />
          <stop offset="1" stopColor="#0b0d10" />
        </radialGradient>
        <radialGradient id={`i${uid}`} cx="50%" cy="50%" r="50%">
          <stop offset="0" stopColor="#fff1f2" />
          <stop offset=".28" stopColor="#ff6b78" />
          <stop offset=".62" stopColor="#ff2d3f" />
          <stop offset="1" stopColor="#8f0f1c" />
        </radialGradient>
      </defs>
      <rect x="2" y="2" width="60" height="60" rx="16" fill={`url(#h${uid})`} stroke="#2b3139" strokeWidth="1.5" />
      <circle cx="32" cy="32" r="19" fill="#07080a" stroke="#3a414b" strokeWidth="1.5" />
      <circle className="eye-halo" cx="32" cy="32" r="15" fill="#ff2d3f" opacity=".28" />
      <circle className="eye-iris" cx="32" cy="32" r="11" fill={`url(#i${uid})`} />
      <circle cx="32" cy="32" r="4" fill="#07080a" />
      <circle cx="28.5" cy="28.5" r="1.8" fill="#fff" opacity=".8" />
    </svg>
  );
}
