import type { ReactNode } from "react";
import { Eye } from "./Eye";

export function Splash({ text, error, hint, children }: { text: string; error?: boolean; hint?: string; children?: ReactNode }) {
  return (
    <main className="screen center" role={error ? "alert" : "status"}>
      <Eye size={72} tone={error ? "dim" : "brand"} className="hero" />
      <p className={error ? "error-text" : ""}>{text}</p>
      {hint && <p className="muted">{hint}</p>}
      {children}
    </main>
  );
}
