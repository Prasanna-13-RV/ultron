# ULTRON phone PWA

Installable, mobile-first React + Vite + TypeScript app. You use it to send commands to your laptop and to
**approve or deny risky actions**. The phone only *queues* jobs in Firestore; the laptop (`bridge/` + `agent/`)
does the work.

Everything sensitive (command text, events, results, approval requests and decisions) is end-to-end encrypted
with a per-device key from the pairing QR (HKDF-SHA256 + AES-256-GCM via WebCrypto, see
[`../protocol/PROTOCOL.md`](../protocol/PROTOCOL.md) section 3). Firestore, Telegram and anyone with a stolen
Firebase login see only ciphertext.

## Setup

```powershell
cd pwa
npm.cmd install
copy .env.example .env      # then fill in the Firebase web config
npm.cmd run dev             # http://localhost:5173
```

Scripts: `dev`, `build`, `preview`, `test` (vitest), `typecheck`, `icons` (regenerate the PNG icons).

### Environment variables

| Variable | Meaning |
|---|---|
| `VITE_FIREBASE_API_KEY` | Firebase web app API key |
| `VITE_FIREBASE_AUTH_DOMAIN` | e.g. `my-project.firebaseapp.com` |
| `VITE_FIREBASE_PROJECT_ID` | Firebase project id |
| `VITE_FIREBASE_APP_ID` | Firebase web app id |
| `VITE_USE_EMULATORS` | `1` = use the Auth emulator (`127.0.0.1:9099`) and Firestore emulator (`127.0.0.1:8080`). Placeholder config is filled in automatically. |

These are public identifiers, not secrets. Access is enforced by the Firestore rules
([`../protocol/firestore.rules`](../protocol/firestore.rules)) and by the encryption.

### Firebase prerequisites

1. Firebase Console -> Authentication -> enable **Email/Password** and create the **owner** user.
2. Put the owner's and the laptop's UIDs into `protocol/firestore.rules` and publish them.
3. Register a Web app (Project settings -> Your apps) and copy its config into `.env`.

### 2-step verification

Firebase email/password sign-in on the client has no free built-in second factor. Turn on **2-step verification
for the Google account that owns the Firebase project**, and use a long unique password for the owner login. The
sign-in screen says the same. A stolen login still cannot drive the laptop because jobs and approvals need the
device key that only the phone and the laptop hold.

## Pairing

On the laptop run `python -m ultron_agent pair`. Open the link (or scan the QR) with the phone:

`https://<pwa-host>/#/pair?o=<officeId>&d=<deviceId>&k=<key>&n=<label>`

The PWA validates the fragment, imports the key as **non-extractable** WebCrypto key material, stores
`{officeId, deviceId, label, keyHandle}` in IndexedDB, wipes the raw bytes and removes the fragment from the address
bar immediately at startup. The key is never logged or rendered. *Settings -> Forget this device* deletes the
IndexedDB database and signs out (also revoke the device on the laptop).

## Deploy to Vercel

1. Import the repo in Vercel, set **Root Directory** to `ultron/pwa` (framework: Vite).
2. Add the four `VITE_FIREBASE_*` variables (Production and Preview). Do **not** set `VITE_USE_EMULATORS`.
3. `vercel.json` already sets `buildCommand: npm run build`, output `dist`, and the SPA rewrite
   `/(.*)` -> `/index.html`.
4. Firebase Console -> Authentication -> Settings -> **Authorized domains** -> add the Vercel domain
   (e.g. `ultron-pwa.vercel.app` and any custom domain). Sign-in fails with `auth/unauthorized-domain` otherwise.
5. Use the HTTPS URL as the pairing host in the agent's configuration.

## Install on the phone

* **Android / Chrome**: open the site -> menu -> *Install app* / *Add to Home screen*.
* **iPhone / iPad (Safari, iOS 16.4+)**: Share -> **Add to Home Screen**. The app shows a hint until installed.

The service worker precaches only the app shell. Firestore and Auth traffic is never cached.

## Architecture

```
src/lib/crypto.ts       PROTOCOL section 3: HKDF, AES-GCM, AAD, base64url, ids (WebCrypto only)
src/lib/pairing.ts      pairing fragment parsing/validation + one-shot hand-off
src/lib/store.ts        IndexedDB: device + key handle, remembered plaintext commands
src/lib/jobs.ts         pure job/event/approval logic (document shapes mirror firestore.rules)
src/lib/status.ts       laptop online/offline computation
src/lib/firebase.ts     Firebase init (long-polling auto-detect, emulator switch)
src/lib/jobService.ts   the only Firestore reads/writes (create job, cancel, approval response)
src/state/              auth, device/keys, data hooks, hash routing
src/ui/                 screens and components
```

## Tests

`npm.cmd test` runs vitest. The crypto tests load `../protocol/test-vectors.json` and, for every vector, check the
derived keys, decryption, byte-identical re-encryption with the vector nonce, and negative cases (wrong AAD
fields, flipped bits, wrong key). Other suites cover pairing parsing, the job/approval document shapes, status
computation, event decryption failure handling, and the IndexedDB store (via `fake-indexeddb`).

## Security notes

* Event/result text is rendered as plain text (React escaping, `white-space: pre-wrap`); there is no
  `dangerouslySetInnerHTML` anywhere.
* An event that does not authenticate shows "Could not verify this message" and its content is discarded.
* Approvals: only the newest request is shown; *Deny* is the prominent default; `danger` risk requires a
  1-second press-and-hold to approve; after `expiresAt` the card shows "Expired — denied automatically".
* The phone only writes what the rules allow: `jobs` create, `cancelRequested: true`, `responses` create.

## Known limitations

* Presence and approval countdowns compare the laptop's timestamps with the phone clock; a phone clock that is
  badly wrong shifts them (and Firestore rejects jobs whose `createdAt` is more than 15 minutes off the server).
* The pairing link carries no timestamp, so the 10-minute pairing expiry is enforced by the laptop only.
