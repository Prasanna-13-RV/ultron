import { useEffect, useState } from "react";
import { UPDATE_LAPTOP_MESSAGE, type ControlOutcome } from "../lib/control";
import { useAppData } from "../state/app";
import { ErrorNote, formatAgo } from "./common";
import { Icon } from "./icons";
import { InstallHint } from "./InstallHint";

export interface SettingsActions {
  signOut: () => Promise<void> | void;
  /** Signs out and wipes the key and remembered commands from this phone. */
  forget: () => Promise<void>;
}

const VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev";
const BUILD = typeof __BUILD_ID__ === "string" ? __BUILD_ID__ : "dev";

function describe(o: Exclude<ControlOutcome, { kind: "ok" }>): string {
  if (o.kind === "update_laptop") return UPDATE_LAPTOP_MESSAGE;
  if (o.kind === "timeout") return "The laptop did not answer in time. Is Ultron running on it?";
  return o.message;
}

function LaptopSection({ label }: { label: string }) {
  const { laptop, rawStatus, now, snapshot, refreshSnapshot, setPaused } = useAppData();
  const [confirmPause, setConfirmPause] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void refreshSnapshot();
  }, [refreshSnapshot]);

  const snap = snapshot.data;
  const paused = snap?.paused ?? null;
  const online = laptop.kind === "online";
  const legacy = snapshot.phase === "update_laptop";

  const toggle = async (target: boolean) => {
    setBusy(true);
    setError(null);
    setConfirmPause(false);
    const o = await setPaused(target);
    if (o.kind !== "ok") setError(describe(o));
    setBusy(false);
  };

  return (
    <>
      <section className="card">
        <div className="row between">
          <h2>Laptop</h2>
          <button type="button" className="icon-btn" aria-label="Refresh laptop state" disabled={!online || snapshot.phase === "loading"} onClick={() => void refreshSnapshot(true)}>
            <Icon name="refresh" size={20} className={snapshot.phase === "loading" ? "spin" : ""} />
          </button>
        </div>
        <dl className="kv">
          <dt>Name</dt><dd>{label}</dd>
          <dt>Status</dt><dd>{laptop.label}</dd>
          {rawStatus?.heartbeatAt ? (<><dt>Last seen</dt><dd>{formatAgo(rawStatus.heartbeatAt, now)}</dd></>) : null}
          {rawStatus?.queueDepth != null ? (<><dt>Queued tasks</dt><dd className="mono">{rawStatus.queueDepth}</dd></>) : null}
          {rawStatus?.coreConnected != null ? (<><dt>Ultron core</dt><dd>{rawStatus.coreConnected ? "Connected" : "Not connected"}</dd></>) : null}
          {snap?.version ? (<><dt>Ultron version</dt><dd className="mono">{snap.version}</dd></>) : null}
          {snap?.models ? (
            <>
              <dt>Models</dt>
              <dd className="tags">
                <span className={`tag${snap.models.cloud ? " on" : ""}`}>Cloud {snap.models.cloud ? "✓" : "—"}</span>
                <span className={`tag${snap.models.local ? " on" : ""}`}>Local {snap.models.local ? "✓" : "—"}</span>
                <span className={`tag${snap.models.copilot ? " on" : ""}`}>Copilot {snap.models.copilot ? "✓" : "—"}</span>
              </dd>
            </>
          ) : null}
          <dt>Voice on laptop</dt>
          <dd>
            <span className="inline-ico"><Icon name="mic" size={16} /></span>{" "}
            {snap?.voice ? (snap.voice.enabled ? `On${snap.voice.engine ? ` · ${snap.voice.engine}` : ""}` : "Off") : "Unknown"}
          </dd>
        </dl>
        {legacy && <p className="muted small-text">{UPDATE_LAPTOP_MESSAGE} Its status details are not available until then.</p>}
        {snapshot.error && snapshot.phase === "error" && <p className="muted small-text">{snapshot.error}</p>}
      </section>

      <section className={`card pause-card${paused ? " is-paused" : ""}`}>
        <div className="row between">
          <h2>Ultron is {paused === null ? "…" : paused ? "paused" : "running"}</h2>
          <span className={`state-pill ${paused ? "paused" : paused === false ? "running" : "unknown"}`}>
            <Icon name={paused ? "pause" : "play"} size={13} />
            {paused === null ? "Unknown" : paused ? "Paused" : "Active"}
          </span>
        </div>
        <p className="muted small-text">
          {paused
            ? "Ultron is not starting new tasks and refuses risky tools. A task already running finishes its current step."
            : "Pause stops new tasks and risky tools until you resume. Running tasks finish their current step."}
        </p>
        {confirmPause ? (
          <div className="stack-list">
            <p><strong>Pause Ultron on the laptop?</strong></p>
            <div className="row">
              <button type="button" className="btn" disabled={busy} onClick={() => setConfirmPause(false)}>Keep running</button>
              <button type="button" className="btn danger-outline" disabled={busy} onClick={() => void toggle(true)}>Yes, pause</button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            className={`btn ${paused ? "primary" : ""}`}
            disabled={busy || !online || legacy}
            onClick={() => (paused ? void toggle(false) : setConfirmPause(true))}
          >
            {busy ? "Working…" : paused ? "Resume Ultron" : "Pause Ultron…"}
          </button>
        )}
        {!online && <p className="muted small-text">Your laptop is offline, so it cannot be paused or resumed from here.</p>}
        {error && <ErrorNote>{error}</ErrorNote>}
      </section>
    </>
  );
}

export function Settings({ device, email, actions }: { device: { label: string; officeId: string; deviceId: string }; email: string; actions: SettingsActions }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const doForget = async () => {
    setBusy(true);
    setError(null);
    try {
      await actions.forget();
    } catch {
      setError("Could not wipe local data. Clear this site's data in your browser settings.");
      setBusy(false);
    }
  };

  return (
    <main className="screen">
      <h1>Settings</h1>

      <LaptopSection label={device.label} />

      <section className="card">
        <h2>This phone</h2>
        <dl className="kv">
          <dt>Device label</dt><dd>{device.label}</dd>
          <dt>Office</dt><dd><code>{device.officeId}</code></dd>
          <dt>Device id</dt><dd><code>{device.deviceId}</code></dd>
          <dt>Signed in as</dt><dd>{email || "—"}</dd>
        </dl>
        <p className="muted small-text">The encryption key is stored non-extractably on this phone and cannot be read back, not even by this app.</p>
        <button className="btn" onClick={() => void actions.signOut()}>Sign out</button>
      </section>

      <InstallHint />
      <section className="card">
        <h2>Install on your home screen</h2>
        <p className="muted small-text">iPhone: Safari → Share → Add to Home Screen (iOS 16.4 or later). Android: browser menu → Install app. It then opens full screen, like an app.</p>
      </section>

      <section className="card">
        <h2>Help and setup</h2>
        <ul className="plain-list small-text">
          <li><strong>Pair another phone:</strong> on the laptop run <code>python -m ultron_agent pair</code> and open the link on the phone.</li>
          <li><strong>Workflows:</strong> create them in the Workflows tab, or put <code>.json</code> files in the <code>workflows</code> folder of your Ultron data folder (docs/WORKFLOWS.md).</li>
          <li><strong>Laptop screen:</strong> the Ultron window on the laptop shows the same approvals and can pause Ultron (docs/LAPTOP-UI.md).</li>
          <li><strong>Voice:</strong> read-only here; set it up on the laptop (docs/VOICE.md).</li>
          <li><strong>Security:</strong> turn on 2-step verification for the Google account that owns the Firebase project and use a long, unique password for the owner login. Even a stolen login cannot make your laptop act: jobs and approvals are end-to-end encrypted with the key only this phone and your laptop hold.</li>
        </ul>
      </section>

      <section className="card danger-zone">
        <h2>Forget this device</h2>
        <p className="muted">Deletes the pairing key and remembered commands from this phone and signs you out. To use it again you must pair again. Also revoke it on your laptop.</p>
        {!confirm ? (
          <button className="btn danger-outline" onClick={() => setConfirm(true)}>Forget this device…</button>
        ) : (
          <div className="stack-list">
            <button className="btn danger" disabled={busy} onClick={() => void doForget()}>{busy ? "Wiping…" : "Yes, wipe this phone"}</button>
            <button className="btn" disabled={busy} onClick={() => setConfirm(false)}>Keep it</button>
          </div>
        )}
        {error && <ErrorNote>{error}</ErrorNote>}
      </section>

      <p className="muted small-text about">ULTRON phone app · version <span className="mono">{VERSION}</span> · build <span className="mono">{BUILD}</span></p>
    </main>
  );
}
