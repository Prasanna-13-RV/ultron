import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { consumePairingFragment } from "./lib/pairing";
import "./styles.css";

// Must run before anything else: it removes the key-bearing fragment from the address bar.
consumePairingFragment();

// Dev-only fixtures preview; `import.meta.env.DEV` is false in production builds so this is removed from them.
if (import.meta.env.DEV && new URLSearchParams(window.location.search).has("preview")) {
  void import("./preview/Preview").then((m) => m.mount());
} else {
  createRoot(document.getElementById("root") as HTMLElement).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
