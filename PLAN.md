# ULTRON — Project Plan

Goal: send a command from the phone and have ULTRON complete the task on the Windows laptop, asking for approval on the phone before any risky action.

## Decisions

| Topic | Decision |
|---|---|
| Base project | ULTRON-main (ProjectJarvisTech) + selected parts from Brahma-Echo |
| Phone channels | One PWA (hosted on Vercel) is the main channel; Telegram bot is a notifier and backup channel |
| Transport | Firebase (Firestore + Auth) as the job bus, same pattern AgenVerse already uses. Render is dropped |
| Command model | The phone only **queues** a job. The laptop claims and runs it. Nothing runs on the phone or the cloud |
| AI brain on laptop | Router: GitHub Copilot (via Copilot SDK / CLI) for code and workspace tasks, Gemini (free) for general tasks, local Ollama offline / for sensitive data |
| Approvals | Always ask on the phone for risky actions; default deny on timeout |
| Phone client | Installable PWA (not a native app) |
| AgenVerse | Must stay independent. Both apps speak the same job-bus protocol but keep separate namespaces and can run alone. Integration comes after Ultron works |
| Out of scope | Unlocking the laptop; Tailscale (blocked on the office laptop) |

Reference clones: `C:\Users\w136630\.copilot\session-state\a523fb3f-a09b-450c-b36e-6a98c53196cc\files\ULTRON-main` and `...\Brahma-Echo`.
Existing project to reuse patterns from: `C:\Users\w136630\Music\AgenVerse\agenverse` (`server\remote-office.mjs`, `server\firebase-client-db.mjs`, `src\remote-firebase.js`, `firestore.remote.rules.example`).

## Architecture

```
Phone PWA (Vercel) --HTTPS--> Firebase Firestore <--outbound listener-- ULTRON agent on laptop
        |                         (job queue, status, heartbeat,                |
        |                          approvals; ciphertext only)                  v
        +---- Telegram bot (notify + backup) ---------------------> Model router: Copilot / Gemini / Ollama
```

- The laptop only makes outbound connections (Firestore real-time listener), so no VPN, open port or firewall change is needed. AgenVerse already runs this way from the same environment.
- **Job lifecycle:** `queued -> claimed -> running -> awaiting_approval -> done | failed | cancelled | expired`. Claiming uses a Firestore transaction so a job runs once. Jobs carry an id (idempotency) and expire if the laptop is offline too long. The phone shows "laptop offline" from the heartbeat (~20 s write, offline after 45 s), as AgenVerse does.
- **Signed and encrypted commands:** the phone pairs once with the laptop by QR and gets a device key. The laptop executes only jobs signed by a paired device key, and approvals are signed the same way. Job text is encrypted, so Firestore holds only ciphertext. A stolen Firebase login alone cannot run anything on the laptop.
- **Two execution modes:** *code mode* hands a workspace task to Copilot (or another coding agent); *desktop mode* uses Ultron's own tool loop (apps, files, browser, screen). The router picks per job.
- **Notifications:** the laptop sends a Telegram message (bot token only, no admin credentials) when approval is needed or a job finishes, with a link to the PWA. No Firebase admin key is stored on the laptop.
- Firebase free (Spark) limits are enough: a 20 s heartbeat is about 4,300 writes a day against a 20,000 write limit. Keep status writes coalesced.

## Tech stack

Chosen to reuse what ULTRON already has in Python, match AgenVerse in Node/React so the two can merge later, and stay on free tiers.

| Layer | Choice | Why |
|---|---|---|
| Laptop core (`agent/`) | Python 3.12, asyncio, Pydantic, SQLite for job state, pytest | ULTRON's actions, memory, task engine and providers are all Python (166 files). 3.12 because ULTRON's packages do not support the installed 3.15 yet |
| Laptop bridge (`bridge/`) | Node 20+ with TypeScript, Firebase JS SDK, `@microsoft/copilot-sdk`, grammY (Telegram), vitest | The Firestore real-time listener needs a client SDK with user sign-in (no admin key). It is the same stack AgenVerse already uses, and the Copilot SDK is Node |
| Core <-> bridge | Loopback-only HTTP + WebSocket on `127.0.0.1` with a random per-run token | Keeps the two runtimes separate and testable |
| Phone PWA (`pwa/`) | React + Vite + TypeScript, `vite-plugin-pwa`, Firebase Auth/Firestore web SDK, WebCrypto (ECDSA P-256 signing, AES-GCM encryption), hosted on Vercel | Same stack as the AgenVerse remote UI, so it can merge later. WebCrypto needs no extra library |
| Job bus | Firebase Spark plan: Firestore + Email/Password Auth (2-step verification) | Free, outbound-only, already proven in your office network by AgenVerse |
| Protocol (`protocol/`) | JSON Schema, with generated TypeScript and Pydantic types | One contract for core, bridge, PWA and, later, AgenVerse |
| Models | Copilot via SDK/CLI (code mode), Gemini API via `google-genai` (general), Ollama (offline / sensitive) | Matches your three options; ULTRON's provider registry already supports Gemini and OpenAI-compatible Ollama |
| Notifications | Telegram Bot API (bot token only) | No admin credentials on the laptop |
| Tests | pytest (core), vitest (bridge, PWA), Firebase Emulator for Firestore rules | Rules are the security boundary, so they get tests |
| Run on the laptop | Windows Task Scheduler at logon (later: packaged exe) | No admin rights needed |

Planned layout:

```
ultron/
  agent/      Python core, imported from ULTRON-main (own venv, run from this folder)
  bridge/     Node/TS: Firestore listener, Telegram, Copilot sidecar
  pwa/        React/Vite phone site
  protocol/   JSON Schemas and generated types
  docs/       Protocol spec, security notes
  PLAN.md
```

## Shared job-bus protocol (for later AgenVerse integration)

- Own namespace per app: `ultronRemote/{officeId}/...` for Ultron, `agenverseRemote/{officeId}/...` for AgenVerse. Ultron uses its own Firebase project, so the two apps share nothing at runtime; a shared project or sign-in is a Phase 7 choice. Neither app reads the other's data.
- Same document shapes: `status`, `heartbeat`, `jobs/{id}`, `approvals/{id}`, `devices/{id}`.
- Same PWA code base: the Ultron screens can later be a route in the AgenVerse remote UI, or the other way round. Until then Ultron ships its own small PWA, copied from the AgenVerse remote UI patterns.
- Integration later = AgenVerse registers as another "agent" on the bus, or Ultron appears as a cabin in the 3D office. Neither requires changing the other's core.

## Risks and cautions

- **Remote control of the PC is a bigger risk than AgenVerse:** AgenVerse's README notes approved Firestore users can act as the relay and alter prompts. For Ultron that would mean running commands on your laptop, so Ultron needs the signed-job design above, Firebase accounts with 2-step verification, and strict Firestore rules (jobs writable only by your UID, status writable only by the laptop identity).
- **Office policy:** a remote-control agent on an office laptop may violate IT policy. Confirm with IT first, or use a personal machine.
- **Credentials:** a Firebase service-account file (`agenverse13-firebase-adminsdk-*.json`) sits in the AgenVerse folder. It is git-ignored and untracked, and AgenVerse says it is not needed, so delete it or rotate the key if it is unused. Ultron must never use admin credentials on the laptop.
- **Copilot Business:** use it only through the official Copilot SDK / CLI and check your organisation's policy. It is not a general-purpose API, so Gemini and Ollama remain the fallbacks.
- **Data:** the Gemini free tier may use prompts for training. Route sensitive tasks to local Ollama.
- **Licenses:** ULTRON is CC BY-NC 4.0 (no commercial use). Brahma forbids rebranding or republishing modified versions under another name. Copy Brahma code for private use only.
- **Missing piece:** ULTRON references `plugins/telegram_remote.py` but it is not in the repo; we write our own.
- **Executor gap:** ULTRON's background agents deliberately cannot act on the PC. Phase 2 adds an approval-gated acting executor.

## Phases

### Phase 0 — Prerequisites (½ day) — network checked from this laptop
- [x] Network check from this office laptop (13 Dec): reachable — Firestore, Firebase Auth, Vercel, GitHub. **Blocked (TLS handshake fails) — `api.telegram.org` and `api.trycloudflare.com`.** So Telegram will not work from this laptop and a Cloudflare quick tunnel cannot be opened; the Firebase job bus is the primary channel, which is why it was chosen
- [ ] Create a new, separate Firebase project for Ultron (Firestore + Email/Password auth); do not reuse the AgenVerse project (steps in `docs/SETUP.md`)
- [ ] Gemini API key; 2-step verification on the Firebase login
- [ ] Telegram bot only if you will run the bridge somewhere that can reach Telegram (`docs/TELEGRAM.md`)
- [ ] Decide which data may use cloud models and which must stay local
- Done when: the laptop can open a Firestore listener on the Ultron namespace (proven against the emulator only)

### Phase 1 — Foundation (1–2 days) — done
- [x] Copy ULTRON into `agent\` (without the old `ULTRON LOCAL` copy), create the Python 3.12 venv, install requirements
- [x] Run the existing tests: 113 run, 111 pass. The 2 errors are in the optional voice path (Kokoro engine not installed; a Gemini-voice-mode routing test)
- [x] Confirm the 19 built-in actions load without the GUI
- [x] Project layout, root `.gitignore`, `NOTICE.md` (CC BY-NC attribution), `git init`
- [x] Headless entry point: `python -m ultron_agent run "<task>"` (approvals asked on the console)
- Done when: tests pass and a text command works locally — verified with a scripted model; not yet with a real Gemini key

### Phase 2 — Headless executor — done (`agent/ultron_agent/`)
- [x] Plan -> act -> verify loop on ULTRON's checkpointed task engine (`runtime.py`, `agents/operator.md`); tools report done / unverified / failed
- [x] Acting tools (files, browser, apps, settings, messages) behind the approval gate (`operator_tools.py`); 3-minute per-call timeout
- [x] Budgets, checkpoints, cancel, audit trail in SQLite (`jobstore.py`)
- [x] Model router: `auto` (Gemini then configured provider) and `local` (own-hardware providers only, never the cloud) (`router.py`)
- Not verified: a real Gemini/Ollama run; "organise my Downloads folder" end to end with a real model

### Phase 3 — Job bus and phone channels — done in code
- [x] Protocol spec, crypto test vectors and Firestore rules (`protocol/`)
- [x] Bridge (`bridge/`, Node/TS): transactional claim, heartbeat, reconnect + resend, cancel, approvals, 7-day clean-up, Telegram
- [x] QR pairing, per-device key, DPAPI-protected at rest, revocation (`python -m ultron_agent pair|devices|revoke`)
- [x] AES-256-GCM end-to-end encryption; Python and WebCrypto interoperate on shared vectors
- [x] PWA (`pwa/`): pairing, sign-in, commands, live progress, cancel, offline status, approvals, installable
- [x] Telegram notifier + read-only backup channel (`docs/TELEGRAM.md`)
- [ ] Screenshots and file transfer (deliberately left out of v1)
- Verified: 25 Firestore rules tests and 5 bridge-vs-emulator tests (real Auth + Firestore emulators, real rules); 4 end-to-end tests that run the real phone crypto -> bridge -> Python core -> real file deletion
- Not verified: a real Firebase project, the PWA on a real phone, Telegram (blocked on this network, see below)

### Phase 4 — Approvals — done in code
- [x] Risky actions pause as `awaiting_approval` with the exact action shown (`risk.py` is a fail-closed whitelist: unknown = needs approval)
- [x] No answer in 5 minutes = denied; approvals are single-use, bound to their job, and need the paired device's key
- [x] Telegram jobs can never approve; Telegram only gets "approval needed" notifications
- Verified by 34 Python tests (forged, replayed, cross-job and wrong-key approvals all do nothing) and the end-to-end approve/deny tests

### Phase 4b — Copilot and model router — Copilot and Gemini done; Ollama not installed
- [x] Gemini (via ULTRON's fallback ladder) tested live with a real key; the office HTTPS-inspection certificate is handled by `truststore`
- [x] Code mode: `copilot_code` tool runs the signed-in Copilot CLI inside ONE folder. `ask` = read-only; `edit` = writes only under that folder, no shell, `.env`/keys/.git blocked; every call needs phone approval (edit = danger); the exact added/changed/removed files are reported. Refused for `local` jobs. Live test found and fixed a write-outside-folder hole
- [x] Desktop mode: Ultron's own tool loop
- [x] `local` mode never uses a cloud model (verified: fails clearly when no local model exists)
- [ ] Install Ollama and test the local model path
- Not done: diff-as-patch preview before the edit is approved (today you approve the prompt + folder, then see the file list)
- Done when: "fix this bug in <repo>" runs through Copilot with a diff approval, and "organise Downloads" runs in desktop mode

### Phase 5 — Port Brahma features (4–6 days)
- [ ] Google Workspace — `actions/google_workspace_mcp.py`
- [ ] Browser automation — `actions/playwright_mcp_client.py`
- [ ] Office tools — `ppt_template_workflow.py`, docx / pdf / xlsx tools
- [ ] Desktop organizer, system diagnostics — `desktop_organizer_mcp.py`, `system_diagnostics_mcp.py`
- [ ] Daily briefing, meeting assistant — `daily_briefing.py`, `meeting_assistant.py`
- [ ] Optional: Discord bot, smart home
- [ ] Skip: self-patching, Instagram, fitness, Brahma branding
- Done when: each ported tool reports done / unverified / failed and has a passing test

### Phase 6 — Reliability and hardening (3 days)
- [ ] Per-action risk levels, rate limits, secrets stored outside the repo
- [ ] Auto-start on login, reconnect handling, "laptop offline" status on the phone
- [ ] Firestore rules review (jobs writable only by your UID, status only by the laptop identity) and full test run
- Done when: it survives a reboot and a network drop without manual steps

### Phase 7 — AgenVerse integration (later, optional)
- [ ] Keep both apps runnable alone, with separate Firestore namespaces
- [ ] Either add Ultron screens as a route in the AgenVerse remote UI, or show Ultron as a cabin/agent in the 3D office through the shared job-bus protocol
- [ ] Shared sign-in only if both apps use the same Firebase project
- Done when: AgenVerse works with Ultron stopped, Ultron works with AgenVerse stopped, and one phone site can reach both

### Phase 8 — Optional extras
- [ ] Routines and scheduled tasks
- [ ] Voice commands from the phone
- [ ] Native Android app, only if PWA notifications prove unreliable

## Estimate

About 4–5 weeks of focused work. Phases 1–4b deliver the core loop: phone -> queued job -> laptop claims it -> model does the work -> approval -> result.
