import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { consumePairingFragment } from "./lib/pairing";
import "./styles.css";

// Must run before anything else: it removes the key-bearing fragment from the address bar.
consumePairingFragment();

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
