import { useState, type FormEvent } from "react";
import { describeAuthError, useAuth } from "../state/auth";
import { Eye } from "./Eye";

export function SignIn({ label }: { label: string }) {
  const { signIn } = useAuth();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await signIn(email, password);
    } catch (err) {
      setError(describeAuthError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="screen center">
      <Eye size={72} className="hero" />
      <h1>ULTRON</h1>
      <p className="muted">Paired with <strong>{label}</strong>. Sign in with the owner account.</p>
      <form className="stack form" onSubmit={submit}>
        <label>
          Email
          <input type="email" autoComplete="username" inputMode="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label>
          Password
          <input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        {error && <p className="error-text" role="alert">{error}</p>}
        <button className="btn primary" type="submit" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
      </form>
      <details className="note">
        <summary>About 2-step verification</summary>
        <p>
          Firebase email/password sign-in has no built-in second factor on the free plan, so turn on{" "}
          <strong>2-step verification</strong> for the Google account that owns the Firebase project (Google
          Account → Security) and use a long, unique password for this owner login.
        </p>
        <p>
          Even a stolen login cannot make your laptop act: jobs and approvals are end-to-end encrypted with the key
          that only this phone and your laptop hold.
        </p>
      </details>
    </main>
  );
}
