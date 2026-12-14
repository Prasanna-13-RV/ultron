import { useState } from "react";
import { useAuth } from "../state/auth";
import { useDevice } from "../state/device";
import { go } from "../state/ui";

export function Settings({ device, email }: { device: { label: string; officeId: string; deviceId: string }; email: string }) {
  const { signOut } = useAuth();
  const { forget } = useDevice();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const doForget = async () => {
    setBusy(true);
    setError(null);
    try {
      await signOut().catch(() => undefined);
      await forget();
      go("/");
    } catch {
      setError("Could not wipe local data. Clear this site's data in your browser settings.");
      setBusy(false);
    }
  };

  return (
    <main className="screen">
      <a className="back" href="#/">← Back</a>
      <h1>Settings</h1>
      <section className="card">
        <dl className="kv">
          <dt>Paired laptop</dt><dd>{device.label}</dd>
          <dt>Office</dt><dd><code>{device.officeId}</code></dd>
          <dt>This phone</dt><dd><code>{device.deviceId}</code></dd>
          <dt>Signed in as</dt><dd>{email || "—"}</dd>
        </dl>
        <p className="muted small-text">The encryption key is stored non-extractably on this phone and cannot be read back, not even by this app.</p>
        <button className="btn" onClick={() => void signOut()}>Sign out</button>
      </section>
      <section className="card danger-zone">
        <h2>Forget this device</h2>
        <p className="muted">Deletes the pairing key and remembered commands from this phone and signs you out. To use it again you must pair again. Also revoke it on your laptop.</p>
        {!confirm ? (
          <button className="btn danger-outline" onClick={() => setConfirm(true)}>Forget this device…</button>
        ) : (
          <div className="stack">
            <button className="btn danger" disabled={busy} onClick={() => void doForget()}>{busy ? "Wiping…" : "Yes, wipe this phone"}</button>
            <button className="btn" disabled={busy} onClick={() => setConfirm(false)}>Keep it</button>
          </div>
        )}
        {error && <p className="error-text" role="alert">{error}</p>}
      </section>
    </main>
  );
}
