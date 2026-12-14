import { useEffect, useState } from "react";

const DISMISS_KEY = "ultron.a2hs.dismissed";

function isIos(): boolean {
  const ua = navigator.userAgent;
  const iPadOs = navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
  return /iPhone|iPad|iPod/.test(ua) || iPadOs;
}

function isStandalone(): boolean {
  return (
    window.matchMedia?.("(display-mode: standalone)").matches === true ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

export function InstallHint() {
  const [show, setShow] = useState(false);
  useEffect(() => {
    let dismissed = false;
    try {
      dismissed = localStorage.getItem(DISMISS_KEY) === "1";
    } catch {
      /* storage blocked */
    }
    setShow(isIos() && !isStandalone() && !dismissed);
  }, []);
  if (!show) return null;
  return (
    <aside className="card hint" aria-label="Install on iPhone">
      <strong>Add ULTRON to your Home Screen</strong>
      <p>
        Tap the <span aria-label="Share button">Share</span> icon in Safari, then <strong>Add to Home Screen</strong>.
        Needs iOS 16.4 or later.
      </p>
      <button
        className="btn small"
        onClick={() => {
          try {
            localStorage.setItem(DISMISS_KEY, "1");
          } catch {
            /* ignore */
          }
          setShow(false);
        }}
      >
        Got it
      </button>
    </aside>
  );
}
