import { useEffect, useRef, useState } from "react";
import { useDevice } from "../state/device";
import type { PairingParse } from "../lib/pairing";
import { wipe } from "../lib/pairing";
import { Eye } from "./Eye";
import { Splash } from "./Splash";

/** Handles a freshly opened pairing link. The key is imported as non-extractable and wiped. */
export function PairingFlow({ offer, onDone }: { offer: PairingParse; onDone: () => void }) {
  const { loading, device, pair } = useDevice();
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const started = useRef(false);

  const doPair = async () => {
    if (offer.kind !== "offer") return;
    try {
      await pair(offer.offer);
      onDone();
    } catch {
      setError("Could not store the key securely on this browser. Pairing failed.");
    }
  };

  useEffect(() => {
    if (offer.kind !== "offer" || loading || started.current) return;
    if (device) {
      setConfirm(true);
      return;
    }
    started.current = true;
    void doPair();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offer, loading, device]);

  if (offer.kind === "invalid") {
    return (
      <Splash text={offer.reason} error hint="Create a new pairing code on your laptop with: python -m ultron_agent pair">
        <button className="btn" onClick={onDone}>Continue</button>
      </Splash>
    );
  }
  if (error) return <Splash text={error} error><button className="btn" onClick={onDone}>Continue</button></Splash>;
  if (confirm && offer.kind === "offer" && device) {
    return (
      <main className="screen center">
        <h1>Replace pairing?</h1>
        <p>
          This phone is already paired with <strong>{device.label}</strong>. Pair with{" "}
          <strong>{offer.offer.label}</strong> instead? The old pairing is overwritten.
        </p>
        <div className="stack">
          <button
            className="btn primary"
            onClick={() => {
              setConfirm(false);
              started.current = true;
              void doPair();
            }}
          >
            Replace pairing
          </button>
          <button
            className="btn"
            onClick={() => {
              wipe(offer.offer.key);
              onDone();
            }}
          >
            Keep current pairing
          </button>
        </div>
      </main>
    );
  }
  return <Splash text="Pairing…" />;
}

export function NotPaired() {
  return (
    <main className="screen center">
      <Eye size={72} className="hero" />
      <h1>ULTRON</h1>
      <p>This phone is not paired with a laptop yet.</p>
      <ol className="steps">
        <li>On your laptop run <code>python -m ultron_agent pair</code>.</li>
        <li>Scan the QR code it shows with this phone's camera and open the link.</li>
      </ol>
      <p className="muted">The key travels in the link's fragment, stays on this phone, and is never sent to any server.</p>
    </main>
  );
}
