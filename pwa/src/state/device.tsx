import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { deriveKeys, importMasterKey, type DerivedKeys } from "../lib/crypto";
import { wipe, type PairingOffer } from "../lib/pairing";
import { loadDevice, pruneCommands, saveDevice, wipeAll, type StoredDevice } from "../lib/store";
import type { Session } from "../lib/jobService";

interface DeviceState {
  loading: boolean;
  error: string | null;
  device: Omit<StoredDevice, "keyHandle"> | null;
  /** Present when paired: everything needed to talk to Firestore for this device. */
  session: Session | null;
  /** Imports the offer's key as non-extractable material, stores it, and wipes the raw bytes. */
  pair: (offer: PairingOffer) => Promise<void>;
  forget: () => Promise<void>;
}

const Ctx = createContext<DeviceState | null>(null);

interface Loaded {
  device: StoredDevice;
  keys: DerivedKeys;
}

const inflight = new WeakMap<PairingOffer, Promise<Loaded>>();

async function importOffer(offer: PairingOffer): Promise<Loaded> {
  try {
    const keyHandle = await importMasterKey(offer.key);
    const device: StoredDevice = {
      officeId: offer.officeId,
      deviceId: offer.deviceId,
      label: offer.label,
      keyHandle,
      pairedAt: Date.now(),
    };
    await saveDevice(device);
    return { device, keys: await deriveKeys(keyHandle) };
  } finally {
    wipe(offer.key);
  }
}

export function DeviceProvider({ children }: { children: ReactNode }) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const device = await loadDevice();
        if (device) {
          const keys = await deriveKeys(device.keyHandle);
          if (!cancelled) setLoaded({ device, keys });
          void pruneCommands().catch(() => undefined);
        }
      } catch {
        if (!cancelled) setError("Could not open secure storage on this browser.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const pair = useCallback(async (offer: PairingOffer) => {
    // One import per offer (React StrictMode runs effects twice; the key bytes are wiped after the first).
    let p = inflight.get(offer);
    if (!p) {
      p = importOffer(offer);
      inflight.set(offer, p);
    }
    setLoaded(await p);
    setError(null);
  }, []);

  const forget = useCallback(async () => {
    setLoaded(null);
    await wipeAll();
  }, []);

  const value = useMemo<DeviceState>(() => {
    const device = loaded ? { officeId: loaded.device.officeId, deviceId: loaded.device.deviceId, label: loaded.device.label, pairedAt: loaded.device.pairedAt } : null;
    const session = loaded
      ? { officeId: loaded.device.officeId, deviceId: loaded.device.deviceId, keys: loaded.keys }
      : null;
    return { loading, error, device, session, pair, forget };
  }, [loaded, loading, error, pair, forget]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useDevice(): DeviceState {
  const v = useContext(Ctx);
  if (!v) throw new Error("DeviceProvider missing");
  return v;
}
