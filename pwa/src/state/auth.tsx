import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { onAuthStateChanged, signInWithEmailAndPassword, signOut as fbSignOut, type User } from "firebase/auth";
import { getFirebaseAuth, missingConfig } from "../lib/firebase";

interface AuthState {
  /** undefined while Firebase is still restoring the session */
  user: User | null | undefined;
  configError: string | null;
  signIn: (email: string, password: string) => Promise<void>;
  signOut: () => Promise<void>;
}

const Ctx = createContext<AuthState | null>(null);

export function describeAuthError(e: unknown): string {
  const code = typeof e === "object" && e !== null && "code" in e ? String((e as { code: unknown }).code) : "";
  switch (code) {
    case "auth/invalid-credential":
    case "auth/wrong-password":
    case "auth/user-not-found":
    case "auth/invalid-email":
      return "Wrong email or password.";
    case "auth/too-many-requests":
      return "Too many attempts. Wait a few minutes and try again.";
    case "auth/network-request-failed":
      return "Cannot reach the server. Check your connection.";
    case "auth/user-disabled":
      return "This account is disabled.";
    default:
      return "Sign-in failed.";
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const missing = missingConfig();
  const configError = missing.length > 0 ? `Missing Firebase config: ${missing.join(", ")}` : null;
  const [user, setUser] = useState<User | null | undefined>(undefined);

  useEffect(() => {
    if (configError) return;
    return onAuthStateChanged(getFirebaseAuth(), (u) => setUser(u), () => setUser(null));
  }, [configError]);

  const signIn = useCallback(async (email: string, password: string) => {
    await signInWithEmailAndPassword(getFirebaseAuth(), email.trim(), password);
  }, []);

  const signOut = useCallback(async () => {
    if (configError) return;
    await fbSignOut(getFirebaseAuth());
  }, [configError]);

  const value = useMemo(() => ({ user: configError ? null : user, configError, signIn, signOut }), [user, configError, signIn, signOut]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthState {
  const v = useContext(Ctx);
  if (!v) throw new Error("AuthProvider missing");
  return v;
}
