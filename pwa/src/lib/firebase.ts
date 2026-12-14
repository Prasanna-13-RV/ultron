import { initializeApp, getApps, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, getAuth, type Auth } from "firebase/auth";
import { connectFirestoreEmulator, initializeFirestore, type Firestore } from "firebase/firestore";

export interface FirebaseEnv {
  apiKey?: string;
  authDomain?: string;
  projectId?: string;
  appId?: string;
}

const env = import.meta.env;

export const useEmulators = env.VITE_USE_EMULATORS === "1";

export const firebaseConfig: FirebaseEnv = {
  apiKey: env.VITE_FIREBASE_API_KEY || (useEmulators ? "demo-key" : undefined),
  authDomain: env.VITE_FIREBASE_AUTH_DOMAIN || (useEmulators ? "localhost" : undefined),
  projectId: env.VITE_FIREBASE_PROJECT_ID || (useEmulators ? "demo-ultron" : undefined),
  appId: env.VITE_FIREBASE_APP_ID || (useEmulators ? "demo-app" : undefined),
};

export function missingConfig(cfg: FirebaseEnv = firebaseConfig): string[] {
  const names: Array<[keyof FirebaseEnv, string]> = [
    ["apiKey", "VITE_FIREBASE_API_KEY"],
    ["authDomain", "VITE_FIREBASE_AUTH_DOMAIN"],
    ["projectId", "VITE_FIREBASE_PROJECT_ID"],
    ["appId", "VITE_FIREBASE_APP_ID"],
  ];
  return names.filter(([k]) => !cfg[k]).map(([, n]) => n);
}

let app: FirebaseApp | undefined;
let auth: Auth | undefined;
let db: Firestore | undefined;

function init(): void {
  if (app) return;
  const missing = missingConfig();
  if (missing.length > 0) throw new Error(`Missing Firebase config: ${missing.join(", ")}`);
  app = getApps()[0] ?? initializeApp(firebaseConfig as Record<string, string>);
  auth = getAuth(app);
  db = initializeFirestore(app, { experimentalAutoDetectLongPolling: true });
  if (useEmulators) {
    connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
    connectFirestoreEmulator(db, "127.0.0.1", 8080);
  }
}

export function getFirebaseAuth(): Auth {
  init();
  return auth as Auth;
}

export function getDb(): Firestore {
  init();
  return db as Firestore;
}
