# ULTRON setup — from zero to your first phone command

Order matters. Everything below is free-tier.

## 1. Firebase project (once, ~10 minutes)

1. https://console.firebase.google.com → **Add project** → name it (e.g. `ultron-yourname`). Skip Analytics.
   Use a **new project, not the AgenVerse one.**
2. **Build → Firestore Database → Create database** (production mode, any region near you).
3. **Build → Authentication → Get started → Email/Password → Enable.**
4. **Authentication → Users → Add user**, twice:
   - `owner@…` — your phone signs in with this. Long unique password.
   - `laptop@…` — the bridge signs in with this. Different long password.
   (Real or made-up addresses both work; they are only login names. No email is ever sent.)
5. Copy both users' **UID** column values.
6. Open `protocol/firestore.rules`, replace `REPLACE_WITH_OWNER_UID` and `REPLACE_WITH_LAPTOP_UID`, then paste the file into
   **Firestore Database → Rules → Publish**.
7. **Project settings → Your apps → Web (</>)** → register an app → copy the config
   (`apiKey`, `authDomain`, `projectId`, `appId`).
8. Turn on 2-step verification on the Google account that owns the Firebase project.

## 2. Laptop agent (core)

Where each key goes:

| Key | Where | How |
|---|---|---|
| Gemini API key | `agent\config\api_keys.json` (git-ignored) | `cd agent; .\.venv\Scripts\python.exe -m ultron_agent set-key` (hidden prompt) |
| Firebase web config (4 values) | `pwa\.env` and `%LOCALAPPDATA%\Ultron\bridge.json` → `firebase` | Already filled from the console |
| Laptop account email + password | `%LOCALAPPDATA%\Ultron\bridge.json` → `laptop` | Edit the file |
| Owner account | Typed on the phone's sign-in screen only | Never stored in a file |
| Telegram bot token + chat id | `%LOCALAPPDATA%\Ultron\bridge.json` → `telegram` | See [TELEGRAM.md](./TELEGRAM.md); needs `api.telegram.org` reachable |

Never put keys in the repo, chat or screenshots.

```powershell
cd agent
.\.venv\Scripts\python.exe -m ultron_agent config --office my-office --pwa-url https://<your-pwa>.vercel.app
.\.venv\Scripts\python.exe -m ultron_agent serve
```

Add your Gemini key with the hidden `set-key` prompt above (it writes `agent\config\api_keys.json`; never commit it), or install
Ollama for local-only mode. Try it without any cloud: `python -m ultron_agent run "list my Downloads folder"`.

Open the laptop dashboard from the URL printed by `serve`. Under **System → AI connections**, select Gemini or
GitHub Copilot CLI and use **Test** to check connectivity. Install and sign in to Copilot CLI separately on the laptop.
The selection applies to phone tasks in auto mode and to the next model turn of running tasks; no automatic fallback
is enabled by this selection. Both services send task content to their respective cloud providers. Local-only tasks
use neither service.

## 3. Bridge

```powershell
cd bridge
npm.cmd install
copy bridge.example.json $env:LOCALAPPDATA\Ultron\bridge.json   # then edit it: Firebase config, officeId, laptop login
npm.cmd run build
npm.cmd start
```

`officeId` is any short name (letters, digits, `-`, `_`) — it must be the same in the agent config, `bridge.json` and the
phone link. Telegram is optional; see [TELEGRAM.md](./TELEGRAM.md).

## 4. Phone site (PWA) on Vercel

```powershell
cd pwa
npm.cmd install
copy .env.example .env      # fill the four VITE_FIREBASE_* values
npm.cmd run build
```

Import the `pwa/` folder in Vercel (framework: Vite), set the same four `VITE_FIREBASE_*` variables, deploy. Then in Firebase
**Authentication → Settings → Authorized domains** add your `*.vercel.app` domain.

## 5. Pair your phone

1. With `serve` and the bridge running: `python -m ultron_agent pair --label "My phone"`. A QR code opens on screen.
2. Scan it with the phone camera → the site opens and stores the device key (it never leaves the phone and is removed from the
   address bar).
3. Sign in with the **owner** account and send your first command. The `pair` window reports "Paired".

Lost phone? In the laptop dashboard, open **Devices → Remove**. New commands and approvals from that phone are
refused; already accepted tasks are not cancelled, so cancel them separately. Alternatively, run
`python -m ultron_agent devices` followed by `python -m ultron_agent revoke <id>`.

## Run order every day

`serve` → bridge → (phone). The bridge keeps retrying until the core is up, so the order is forgiving. To start both at logon,
create a Task Scheduler task for each command (the plan's Phase 6).

## What is protected

| Threat | Protection |
|---|---|
| Someone steals your Firebase login | Cannot run anything: jobs and approvals need the device key |
| Firestore / Telegram / Vercel staff or logs | Only ciphertext |
| A web page or file tries to talk the AI into acting | Risky actions need your signed approval on the phone |
| The AI asks for something dangerous | Held; no answer in 5 minutes = denied |
| Replay of an old command | Single-use job ids, 15-minute freshness window |
| Stolen Telegram account | Read-only requests only; cannot approve |
