import { useMemo, useState } from "react";
import { AuthProvider, useAuth } from "./state/auth";
import { DeviceProvider, useDevice } from "./state/device";
import { go, useRoute } from "./state/ui";
import { takePendingPairing, type PairingParse } from "./lib/pairing";
import { PairingFlow, NotPaired } from "./ui/PairScreen";
import { SignIn } from "./ui/SignIn";
import { Shell } from "./ui/Shell";
import type { SettingsActions } from "./ui/Settings";
import { Splash } from "./ui/Splash";

function Gate() {
  const device = useDevice();
  const auth = useAuth();
  const route = useRoute();
  const [offer, setOffer] = useState<PairingParse>(() => takePendingPairing());
  const actions = useMemo<SettingsActions>(
    () => ({
      signOut: () => auth.signOut(),
      forget: async () => {
        await auth.signOut().catch(() => undefined);
        await device.forget();
        go("/");
      },
    }),
    [auth, device],
  );

  if (offer.kind !== "none") return <PairingFlow offer={offer} onDone={() => setOffer({ kind: "none" })} />;
  if (device.loading) return <Splash text="Opening secure storage…" />;
  if (device.error) return <Splash text={device.error} error />;
  if (!device.session || !device.device) return <NotPaired />;
  if (auth.configError) return <Splash text={auth.configError} error hint="Copy .env.example to .env and fill in your Firebase web config." />;
  if (auth.user === undefined) return <Splash text="Restoring session…" />;
  if (auth.user === null) return <SignIn label={device.device.label} />;
  return <Shell session={device.session} device={device.device} route={route} email={auth.user.email ?? ""} actions={actions} />;
}

export function App() {
  return (
    <AuthProvider>
      <DeviceProvider>
        <Gate />
      </DeviceProvider>
    </AuthProvider>
  );
}
