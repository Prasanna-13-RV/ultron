# ULTRON upgrade contract (v1.1) — read this before touching anything

Shared by six parallel workstreams. **Respect file ownership.** If you need a change in a file you do not own,
do not edit it: work around it and report it in your final message.

Everything here is **additive and backwards compatible**. No Firestore rules change, no new event kinds, no new
document fields: all new data travels inside the end-to-end encrypted payloads (so the already-published rules
keep working and the already-paired phone keeps working).

## 0. Design system ("ULTRON vibe") — used by the phone and the laptop UI

Dark metal, a glowing red "eye" as the brand mark, calm and professional (think Iron-Man HUD, not a game).
Tokens (CSS custom properties; both UIs must define these names):

```
--bg:#07080a  --panel:#0e1013  --panel-2:#14171b  --line:#1d2228  --text:#e9edf2  --muted:#8a94a1
--brand:#ff2d3f (the eye, logo glow, active nav indicator)  --brand-glow:rgba(255,45,63,.35)
--ok:#2ee6a6   --warn:#ffb020 (write-level approvals)   --danger:#ff3b4e (danger-level, solid fill + icon + word "DANGER")
--info:#5ad1ff (links, running state)   --radius:14px   font: system UI, numbers in a mono face
```
Rules: red is for the brand and danger only; never rely on colour alone (always an icon or a word);
touch targets ≥ 44 px on the phone; motion is subtle (slow pulse on the eye, 150–200 ms transitions) and
honours `prefers-reduced-motion`; no external fonts/CDNs/images (everything is bundled — corporate network).

## 1. Payload changes (all INSIDE the encrypted envelopes)

### 1.1 job payload (c2l, kind `job`) — extended
```jsonc
{ "text": string ≤4000, "ts": ms, "mode": "auto"|"local",
  "op": "run" | "workflow.list" | "workflow.save" | "workflow.delete" | "workflow.run" | "snapshot" | "pause" | "resume",   // default "run"
  "workflow": { "id": string, "params": { [key]: string } },     // op = workflow.run
  "definition": { ...Workflow... }                                 // op = workflow.save
}
```
* `op:"run"` is today's behaviour (`text` required). For every other op `text` may be a short label (still 1–4000 chars so the
  existing rules/validation accept it — the PWA sends e.g. `"workflow.list"`).
* Control ops (`workflow.list|save|delete`, `snapshot`, `pause`, `resume`) are answered by the core **directly, without a
  model and without approvals**, with one `result` event whose payload is `{status:"done", text, data}`; `data` (object,
  ≤ 16 KB serialized) carries the machine-readable answer. `workflow.save/delete` DO need approval (type `approve`, level `write`).
* `pause`: the core stops starting new tool calls and new jobs (running ones finish their current call), refuses to run
  risky tools, speaks/shows "paused"; `resume` undoes it. Also available from the laptop UI. State is in `status` (`paused`).
* `workflow.run`: the core renders the workflow prompt with `params`, shows ONE approval (type `workflow_start`, see 1.3)
  and then runs it with the workflow's declared grants.

### 1.2 result event payload (l2c) — extended
`{ "status": "done"|"failed"|"cancelled", "text": string, "data"?: object }`

### 1.3 approval_request event payload (l2c) — extended (kind stays `approval_request`)
```jsonc
{ "approvalId", "tool", "risk": "write"|"danger", "summary", "details", "expiresAt",       // as before
  "type": "approve" | "handoff" | "workflow_start",                                          // default "approve"
  "scopes": ["once"] | ["once","job"],                                                        // which answers are accepted
  "grants"?: [ { "tool": string, "actions"?: string[], "risk": "write"|"danger", "why"?: string } ],   // workflow_start only
  "step"?: { "n": number, "of"?: number, "title"?: string } }                                 // optional progress hint
```
* `type:"handoff"` = "I need YOU to do something on the laptop (e.g. sign in), then tell me to continue". Buttons:
  **Continue** (decision `approve`) / **Cancel task** (`deny`). `risk` is `write`. Nothing is executed by approving it.
* `scopes` contains `"job"` only for risk `write` of type `approve` (never for `danger`, never for handoff).
  Answering with scope `job` grants **every later `write`-level call in this job** without asking again. `danger` calls
  always ask, except tools explicitly listed in an approved `workflow_start` grants with `risk:"danger"`.
* `workflow_start`: shown once when a workflow is run; approving it grants exactly `grants[]` for this job.

### 1.4 approval response payload (c2l, kind `approval`) — extended
`{ "decision": "approve"|"deny", "scope"?: "once"|"job", "ts": ms }`  (`scope` default `once`; ignored unless offered in `scopes`).

### 1.5 status document (laptop → Firestore, written by the bridge) — unchanged
The bridge copies `{state, queueDepth}` from core `status` messages; the core adds nothing new to the Firestore doc.
`paused` is reported by the PWA via the `snapshot` control op.

### 1.6 snapshot (`op:"snapshot"`) `data`
```jsonc
{ "version", "paused": bool, "voice": {"enabled": bool, "engine": string},
  "models": {"cloud": bool, "local": bool, "copilot": bool},
  "pending": [ { "jobId", "approvalId", "type", "risk", "summary", "expiresAt" } ],
  "jobs": [ { "jobId", "state", "title", "startedAt", "finishedAt"? } ] }          // last 20
```

## 2. Workflow definition (JSON; stored in `<ULTRON_HOME>\workflows\<id>.json`; samples shipped in `agent/workflows/`)
```jsonc
{ "id": "defects-to-excel",                       // [a-z0-9-]{3,40}
  "name": "Defects → Excel", "description": "…", "icon": "table",   // icon: one of table|globe|mail|file|chart|tool|clock
  "params": [ { "key": "url", "label": "Ticket list address", "type": "text|folder|number|choice", "required": true,
                "default": "", "choices": [] } ],
  "prompt": "Instruction text with {{param}} placeholders. Written for the operator agent.",
  "tools": ["web_session","excel_writer","request_user_action"],   // tools offered to the model ([] = all)
  "grants": [ { "tool": "web_session", "actions": ["open","read","click","scroll","type"], "risk": "write", "why": "Browse the ticket site" },
              { "tool": "excel_writer", "risk": "write", "why": "Create the Excel file" } ],
  "mode": "auto",                                  // or "local"
  "schedule": null                                 // later: {"daily":"09:00"} | {"every_minutes":60}
}
```
Rules: `grants` are what the user approves once at start; every grant is shown to the user in plain words
(`why`). A grant with `risk:"danger"` is allowed but is highlighted. Unknown tools in `tools`/`grants` make the
definition invalid. Param values are substituted as plain text and are never executed as code.

## 3. Core Python API (what the laptop UI and tests rely on)

`ultron_agent.runtime.Runtime` gains (A implements, B consumes):

```python
rt.snapshot() -> dict            # {"status": {"state","paused","bridge_connected","version"}, "jobs":[…], "approvals":[…pending…],
                                 #  "devices":[{"id","label","status","last_seen"}], "workflows":[…definitions…],
                                 #  "voice": {"enabled","engine"}, "models": {"cloud","local","copilot"}}
rt.subscribe(fn) -> unsubscribe  # fn(event: dict) called from worker threads; events:
                                 #  {"type":"job","jobId","state","title"} {"type":"progress","jobId","kind","text"}
                                 #  {"type":"approval","action":"open"|"closed","approval":{…}} {"type":"audit","entry":{…}}
                                 #  {"type":"status","paused":bool,"bridge_connected":bool}
rt.resolve_local(approval_id, decision: "approve"|"deny", scope="once") -> str   # same gate as the phone; origin "local"
rt.cancel_job(job_id) -> bool
rt.run_workflow_local(workflow_id, params: dict, mode="auto") -> str            # returns job id; approvals appear like any job
rt.set_paused(bool)
rt.audit(job_id=None, limit=100) -> list[dict]
rt.workflows -> ultron_agent.workflows.WorkflowStore    # list(), get(id), save(def), delete(id), render(def, params) -> str, validate(def)
rt.speak -> callable|None        # Runtime(speak=…): called as speak(text, priority) — priority "normal"|"urgent"
```
Dashboard attach point (B implements): `ultron_agent/dashboard/__init__.py: def attach(link, runtime) -> str` adds routes to
`link.app` (the core's loopback FastAPI app) and returns the dashboard URL. A's `serve` command calls it if importable.
Voice (D implements): `ultron_agent/voice.py: class Speaker` — `Speaker.from_config() -> Speaker`, `.say(text, priority="normal")`
(non-blocking, queued, interruptible), `.stop()`, `.enabled` property, `.engine` name, `.set_enabled(bool)`.
The operator tool `request_user_action(message)` (A) raises a `handoff` approval and returns `done: the user confirmed`
or `failed: the user declined`.

## 4. File ownership

| Workstream | Owns (create/edit) | Must not touch |
|---|---|---|
| **A core** | `agent/ultron_agent/{runtime,approvals,operator_tools,risk,jobstore,link,__main__,workflows,paths}.py`, `agent/workflows/` index only, `agent/ultron_agent/tests/test_{runtime,workflows,approvals_scope,control}*.py`, protocol docs addendum in `protocol/PROTOCOL.md` | dashboard/, voice.py, actions/, pwa/, bridge/ |
| **B laptop UI** | `agent/ultron_agent/dashboard/**`, `agent/ultron_agent/tests/test_dashboard*.py`, `docs/LAPTOP-UI.md` | everything else |
| **C phone** | `pwa/**` | everything else |
| **D voice** | `agent/ultron_agent/voice.py`, `agent/ultron_agent/tests/test_voice*.py`, `docs/VOICE.md` | everything else (A wires it into `serve`) |
| **E Brahma ports** | `agent/actions/<new files>.py`, `agent/ultron_agent/tests/test_ports*.py`, `docs/PORTS.md`, `NOTICE.md` (append) | existing `agent/actions/*` files, risk.py (call `risk.register(...)` from your own modules) |
| **F web + excel tools + sample workflows** | `agent/actions/{web_session,excel_writer}.py`, `agent/workflows/*.json` (samples), `agent/ultron_agent/tests/test_web*.py`, `test_excel*.py`, `docs/WORKFLOWS.md` | everything else |

All Python runs with `agent\.venv\Scripts\python.exe` (Python 3.12). Tests: `cd agent; $env:QT_QPA_PLATFORM="offscreen"; .\.venv\Scripts\python.exe -m unittest ultron_agent.tests.<module>`.
npm must be `npm.cmd`/`npx.cmd`. Do not write files from PowerShell; use the file tools. Never print or store secrets.
The machine is slow: run only YOUR tests, not the whole repository's suites. No git commits.
