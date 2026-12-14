import type { ReactNode } from "react";

export function Splash({ text, error, hint, children }: { text: string; error?: boolean; hint?: string; children?: ReactNode }) {
  return (
    <main className="screen center" role={error ? "alert" : "status"}>
      <div className={`logo${error ? " bad" : ""}`} aria-hidden="true">U</div>
      <p className={error ? "error-text" : ""}>{text}</p>
      {hint && <p className="muted">{hint}</p>}
      {children}
    </main>
  );
}
