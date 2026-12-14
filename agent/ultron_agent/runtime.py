"""The runtime: turns bridge messages into authenticated, approved, audited work.

    bridge --job--> verify device + signature + freshness + replay --> engine (operator agent)
    engine/tools --events--> encrypt for the device --> bridge --> phone
    phone --approval (signed)--> gate.resolve --> the waiting tool call continues or is refused

Nothing the cloud or the model says can skip a check in here. The laptop UI uses the Python API at
the bottom of this class (snapshot / subscribe / resolve_local / cancel_job / run_workflow_local /
set_paused / audit): it goes through the very same gate and job store as the phone.
"""
from __future__ import annotations

import json
import threading
import time
import traceback

from core.tasks.engine import TaskEngine
from ultron_agent import __version__, approvals, copilot_code, crypto, operator_tools, paths
from ultron_agent.devices import DeviceRegistry
from ultron_agent.jobstore import TERMINAL, JobStore
from ultron_agent.operator_tools import JobContext, OperatorTools
from ultron_agent.risk import WRITE, DANGER, Risk
from ultron_agent.router import AUTO, LOCAL, Router
from ultron_agent.workflows import WorkflowError, WorkflowStore

CLOCK_SKEW_MS = 15 * 60 * 1000
MAX_TEXT = 4000
MAX_ACTIVE_JOBS = 8
MAX_EVENTS = 200
EVENT_RESERVE = 10            # the last slots are kept for the result
EVENT_TEXT = 6000
MAX_DATA = 16 * 1024          # serialized size of a control answer's `data`
SPEAK_RESULT = 200
SPEAK_SUMMARY = 160
AUTH_ALERT_EVERY = 600        # seconds between "failed authentication" alerts
CONTROL_OPS = ("workflow.list", "workflow.save", "workflow.delete", "snapshot", "pause", "resume")
OPS = ("run", "workflow.run") + CONTROL_OPS

_OLD_RULE = "You cannot act on the user's computer, send messages, sign in or buy anything."
_NEW_RULE = ("You CAN act on the user's computer with your tools. Anything that changes something is "
             "held until the user approves it on their phone; if it is refused, report it.")


class OperatorEngine(TaskEngine):
    """The stock task engine, told which model mode a task runs in and where events go."""

    def __init__(self, *args, on_event=None, **kwargs):
        self.on_event = on_event or (lambda *_a: None)
        self._tl = threading.local()
        super().__init__(*args, **kwargs)

    def current_mode(self) -> str:
        return getattr(self._tl, "mode", AUTO)

    def _run(self, tid: str) -> None:
        task = self.store.get(tid) or {}
        self._tl.mode = LOCAL if task.get("mode") == LOCAL else AUTO
        super()._run(tid)

    def _event(self, tid: str, kind: str, text: str) -> None:
        super()._event(tid, kind, text)
        try:
            self.on_event(tid, kind, text)
        except Exception:
            traceback.print_exc()

    def _system_prompt(self, task, profile, has_web):
        prompt = super()._system_prompt(task, profile, has_web)
        return prompt.replace(_OLD_RULE, _NEW_RULE) if _OLD_RULE in prompt else prompt + "\n" + _NEW_RULE


def _fit(data: dict) -> dict:
    """Keeps a control answer's `data` under MAX_DATA by shortening, then dropping, list entries."""
    def size() -> int:
        return len(json.dumps(data, ensure_ascii=False, default=str).encode("utf-8"))
    if size() <= MAX_DATA:
        return data
    for wf in data.get("workflows") or []:
        wf["prompt"] = str(wf.get("prompt", ""))[:200]
    for key in ("workflows", "jobs", "pending"):
        items = data.get(key)
        while isinstance(items, list) and items and size() > MAX_DATA:
            items.pop()
            data["truncated"] = True
    return data


class Runtime:
    def __init__(self, send, devices: DeviceRegistry | None = None, store: JobStore | None = None,
                 router: Router | None = None, approval_timeout: float = approvals.DEFAULT_TIMEOUT,
                 clock=time.time, actions=None, engine: TaskEngine | None = None, log=print,
                 speak=None, workflows: WorkflowStore | None = None):
        self.send_raw = send
        self.devices = devices or DeviceRegistry()
        self.store = store or JobStore()
        self.router = router or Router()
        self.speak = speak                     # speak(text, "normal" | "urgent"); fire and forget
        self.workflows = workflows or WorkflowStore(
            known_tools=lambda: operator_tools.tool_names(self._actions), log=log)
        self.bridge_probe = None               # optional callable -> bool, set by `serve` (link.connected)
        self.voice_info = None                 # optional callable -> {"enabled", "engine"}
        self._clock = clock
        self._actions = actions
        self._log = log
        self._lock = threading.RLock()
        self._subs: list = []
        self._subs_lock = threading.Lock()
        self._cancelled: set[str] = set()
        self._launching: set[str] = set()      # accepted jobs waiting for an approval / for resume before they start
        self._held: list[tuple] = []           # jobs that arrived while paused
        self._bridge = False
        self._models_cache: tuple[float, dict] | None = None
        self._last_auth_alert = 0.0
        self._paused = self.store.get_meta("paused") == "1"
        self.store.listen(lambda entry: self._publish({"type": "audit", "entry": entry}))
        self.gate = approvals.ApprovalGate(self._announce_approval, self._approval_settled,
                                           timeout=approval_timeout, clock=clock)
        self.engine = engine or OperatorEngine(
            paths.tasks_dir(), paths.reports_dir(), [paths.AGENT_ROOT / "agents"],
            notify=self._on_notify, tools_factory=self._tools_factory, ask_fn=self._ask,
            on_event=self._on_event, max_parallel=2, log=log)

    # ── plumbing ─────────────────────────────────────────────────────────────
    def send(self, msg: dict) -> None:
        try:
            self.send_raw(msg)
        except Exception:
            traceback.print_exc()

    def _ask(self, system, turns, decls):
        mode = self.engine.current_mode() if hasattr(self.engine, "current_mode") else AUTO
        return self.router.ask(system, turns, decls, mode)

    def _tools_factory(self, task: dict, _profile):
        job = JobContext(job_id=task.get("job_id", ""), origin=("pwa" if task.get("channel") == "pwa"
                                                                 else task.get("channel", "local")),
                         mode=task.get("mode", AUTO), tools=task.get("workflow_tools") or None)
        return OperatorTools(job, self.gate, self.store, actions=self._actions,
                             cancelled=lambda j=job.job_id: j in self._cancelled, log=self._log,
                             paused=lambda: self._paused)

    def _say(self, text: str, priority: str = "normal") -> None:
        fn = self.speak
        if not fn or not text:
            return
        try:
            fn(text, priority)
        except Exception:
            pass

    def _publish(self, event: dict) -> None:
        with self._subs_lock:
            subs = list(self._subs)
        for fn in subs:
            try:
                fn(event)
            except Exception:                 # a broken listener must never break the runtime
                pass

    # ── entry point for everything the bridge sends ─────────────────────────
    def handle(self, msg: dict) -> None:
        op = msg.get("op")
        try:
            if op == "hello":
                self.on_connect()
            elif op == "job":
                self._on_job(msg)
            elif op == "response":
                self._on_response(msg)
            elif op == "cancel":
                self._on_cancel(msg)
        except Exception:
            traceback.print_exc()

    def on_connect(self) -> None:
        self.set_bridge_connected(True)
        self.send({"op": "ready", "core": __version__})
        for job in self.store.unfinished():
            if job and not job.get("task_id") and job["job_id"] not in self._launching:
                # the core stopped between accepting and starting
                self._finish(job["job_id"], "failed", "The agent restarted before this task started.")
        self._send_status()

    def set_bridge_connected(self, connected: bool) -> None:
        if connected != self._bridge:
            self._bridge = connected
            self._publish({"type": "status", "paused": self._paused, "bridge_connected": self.bridge_connected})

    @property
    def bridge_connected(self) -> bool:
        if self.bridge_probe:
            try:
                return bool(self.bridge_probe())
            except Exception:
                pass
        return self._bridge

    # ── jobs ─────────────────────────────────────────────────────────────────
    def _ack(self, job_id, accepted: bool, code: str | None = None) -> None:
        msg = {"op": "ack", "jobId": job_id, "accepted": accepted}
        if code:
            msg["errorCode"] = code
        self.send(msg)

    def _register(self, job_id: str, device_id: str | None, origin: str, title: str, chat_id: str = "") -> None:
        self.store.register(job_id, device_id, origin, chat_id, title=title)
        self._publish_job(job_id)

    def _on_job(self, msg: dict) -> None:
        job_id = msg.get("jobId")
        if not crypto.valid_id(job_id):
            return
        if msg.get("origin") == "telegram":
            return self._on_telegram_job(msg)
        device_id, now_ms = msg.get("deviceId"), int(self._clock() * 1000)
        if msg.get("origin") != "pwa" or not isinstance(msg.get("expiresAt"), (int, float)):
            return self._ack(job_id, False, "bad_request")
        if msg["expiresAt"] < now_ms:
            return self._ack(job_id, False, "expired")

        device = self.devices.get(device_id)
        if device is None:
            self.store.audit(job_id, "reject", "unknown device")
            return self._ack(job_id, False, "unknown_device")
        try:
            body = crypto.open_(device.key, crypto.C2L, device_id, job_id, "job", msg.get("env"))
        except crypto.CryptoError as e:
            self.store.audit(job_id, "reject", f"bad_auth: {e}")
            self._auth_alert(device)
            return self._ack(job_id, False, "bad_auth")

        existing = self.store.get(job_id)
        if existing:                                     # a resend after a bridge restart — never run twice
            if existing["state"] in TERMINAL:
                self.send({"op": "state", "jobId": job_id, "state": existing["state"]})
            return self._ack(job_id, True)

        text, ts = body.get("text"), body.get("ts")
        if (not isinstance(text, str) or not text.strip() or len(text) > MAX_TEXT
                or not isinstance(ts, (int, float)) or abs(ts - now_ms) > CLOCK_SKEW_MS):
            self.store.audit(job_id, "reject", "bad_request (empty, too long or stale)")
            return self._ack(job_id, False, "expired" if isinstance(ts, (int, float)) else "bad_request")

        op = body.get("op", "run")
        problem = self._bad_op(op, body)
        if problem:
            self.store.audit(job_id, "reject", f"bad_request ({problem})")
            return self._ack(job_id, False, "bad_request")
        if op in ("run", "workflow.run") and len(self.store.unfinished()) >= MAX_ACTIVE_JOBS:
            return self._ack(job_id, False, "bad_request")

        mode = LOCAL if body.get("mode") == LOCAL else AUTO
        title = text.strip() if op == "run" else op
        self._register(job_id, device_id, "pwa", title)
        self.devices.touch(device_id)
        self.store.audit(job_id, "accepted", f"device {device.label!r}, op {op}, mode {mode}")
        self._ack(job_id, True)
        if op == "run":
            self._start(job_id, text.strip(), "pwa", mode)
        elif op == "workflow.run":
            self._workflow_from_phone(job_id, body["workflow"], mode)
        else:
            self._control(job_id, op, body)

    @staticmethod
    def _bad_op(op, body: dict) -> str | None:
        if not isinstance(op, str) or op not in OPS:
            return "unknown op"
        if op == "workflow.run":
            wf = body.get("workflow")
            if not isinstance(wf, dict) or not isinstance(wf.get("id"), str):
                return "workflow.run needs workflow.id"
            params = wf.get("params", {})
            if not isinstance(params, dict) or not all(isinstance(k, str) for k in params):
                return "workflow.params must be an object"
        elif op == "workflow.save" and not isinstance(body.get("definition"), dict):
            return "workflow.save needs a definition"
        elif op == "workflow.delete":
            wf = body.get("workflow")
            if not isinstance(wf, dict) or not isinstance(wf.get("id"), str):
                return "workflow.delete needs workflow.id"
        return None

    def _on_telegram_job(self, msg: dict) -> None:
        job_id, text = msg["jobId"], msg.get("text")
        chat = str(msg.get("chatId") or "")
        if not isinstance(text, str) or not text.strip() or not chat or self.store.get(job_id):
            return
        if len(self.store.unfinished()) >= MAX_ACTIVE_JOBS:
            return self.send({"op": "telegram", "chatId": chat, "text": "Too many tasks running; try again shortly."})
        self._register(job_id, None, "telegram", text.strip(), chat_id=chat)
        self.store.audit(job_id, "accepted", f"telegram chat {chat}")
        note = ("[CHANNEL] This came from Telegram. You may only read, search and look things up; "
                "anything that changes the computer is refused here and must be sent from the app.\n\n")
        self._start(job_id, note + text.strip()[:MAX_TEXT], "telegram", AUTO)

    def _start(self, job_id: str, text: str, channel: str, mode: str, tools: list | None = None) -> None:
        with self._lock:
            self._launching.add(job_id)
            held = self._paused
            if held:
                self._held.append((job_id, text, channel, mode, tools))
        if held:
            self.store.audit(job_id, "held", "ULTRON is paused; the task starts when it is resumed")
            self._progress(job_id, "progress", "ULTRON is paused: this task starts when it is resumed.")
            return
        self._start_now(job_id, text, channel, mode, tools)

    def _start_now(self, job_id: str, text: str, channel: str, mode: str, tools: list | None) -> None:
        try:
            task = self.engine.start(text, agent="operator", deliver="silent", origin="phone",
                                     extra={"job_id": job_id, "channel": channel, "mode": mode,
                                            "workflow_tools": list(tools or [])})
        except Exception as e:
            return self._finish(job_id, "failed", f"Could not start the task: {e}")
        job = self.store.get(job_id)
        if job and job["state"] not in TERMINAL:        # the task may already have finished
            self.store.set_state(job_id, "running", task_id=task["id"])
        self._launching.discard(job_id)
        self._publish_job(job_id)
        self._send_status()

    def _release_held(self) -> None:
        with self._lock:
            held, self._held = self._held, []
        for job_id, text, channel, mode, tools in held:
            if job_id in self._cancelled:
                continue
            self._start_now(job_id, text, channel, mode, tools)

    def _on_cancel(self, msg: dict) -> None:
        job_id = msg.get("jobId")
        if crypto.valid_id(job_id):
            self._cancel(job_id, "the phone")

    def _cancel(self, job_id: str, who: str) -> bool:
        job = self.store.get(job_id) if crypto.valid_id(job_id) else None
        if not job or job["state"] in TERMINAL:
            return False
        self._cancelled.add(job_id)
        self.gate.cancel_job(job_id)
        with self._lock:
            was_held = any(h[0] == job_id for h in self._held)
            self._held = [h for h in self._held if h[0] != job_id]
        self.store.audit(job_id, "cancel", f"requested from {who}")
        if was_held:
            self._finish(job_id, "cancelled", "Cancelled.")
        elif job.get("task_id"):
            self.engine.cancel(job["task_id"])
        elif job_id not in self._launching:               # nothing is running it
            self._finish(job_id, "cancelled", "Cancelled.")
        return True

    # ── control ops: answered here, no model ─────────────────────────────────
    def _answer(self, job_id: str, status: str, text: str, data: dict | None = None) -> None:
        self._finish(job_id, status, text, data=_fit(data) if data else None, quiet=True)

    def _control(self, job_id: str, op: str, body: dict) -> None:
        try:
            if op == "workflow.list":
                items = self.workflows.list()
                self._answer(job_id, "done", f"{len(items)} workflow(s).", {"workflows": items})
            elif op == "snapshot":
                self._answer(job_id, "done", "Status.", self._phone_snapshot())
            elif op in ("pause", "resume"):
                self.set_paused(op == "pause")
                self._answer(job_id, "done", "Paused." if self._paused else "Resumed.", {"paused": self._paused})
            else:
                with self._lock:
                    self._launching.add(job_id)
                target = self._save_flow if op == "workflow.save" else self._delete_flow
                arg = body["definition"] if op == "workflow.save" else body["workflow"]["id"]
                threading.Thread(target=self._guarded, args=(job_id, target, arg), daemon=True,
                                 name=f"ctl-{job_id[:6]}").start()
        except Exception as e:
            traceback.print_exc()
            self._answer(job_id, "failed", f"That did not work: {type(e).__name__}")

    def _guarded(self, job_id: str, fn, *args) -> None:
        try:
            fn(job_id, *args)
        except Exception as e:
            traceback.print_exc()
            self._finish(job_id, "failed", f"That did not work: {type(e).__name__}", quiet=True)

    def _confirm(self, job_id: str, tool: str, rk: Risk) -> str | None:
        """None if the user approved, else the reason it was not."""
        decision = self.gate.request(job_id, tool, rk, cancelled=lambda: job_id in self._cancelled,
                                     scopes=[approvals.ONCE])
        self.store.audit(job_id, "tool", f"{decision} {rk.level}: {rk.summary}")
        if decision == approvals.APPROVED:
            return None
        return {approvals.DENIED: "you denied it", approvals.EXPIRED: "no answer in time",
                approvals.CANCELLED: "it was cancelled"}.get(decision, "it was not approved")

    @staticmethod
    def _describe_workflow(wf: dict) -> str:
        lines = [f"id: {wf['id']}", f"tools: {', '.join(wf['tools']) or 'all'}"]
        lines += [f"may {g['tool']}{' (' + ', '.join(g['actions']) + ')' if g.get('actions') else ''} "
                  f"[{g['risk']}]: {g.get('why', '')}" for g in wf["grants"]]
        return "\n".join(lines)

    def _save_flow(self, job_id: str, definition: dict) -> None:
        try:
            wf = self.workflows.check(definition)
        except WorkflowError as e:
            return self._answer(job_id, "failed", f"Not saved: {e}")
        verb = "Replace" if self.workflows.get(wf["id"]) else "Save"
        level = DANGER if any(g["risk"] == DANGER for g in wf["grants"]) else WRITE
        why = self._confirm(job_id, "workflow.save", Risk(level, f"{verb} workflow: {wf['name']}",
                                                          self._describe_workflow(wf)))
        if why:
            return self._answer(job_id, "cancelled" if job_id in self._cancelled else "failed",
                                f"Not saved: {why}.")
        saved = self.workflows.save(wf)
        self._answer(job_id, "done", f"Saved workflow {saved['name']}.", {"workflow": saved})

    def _delete_flow(self, job_id: str, workflow_id: str) -> None:
        wf = self.workflows.get(workflow_id)
        if wf is None:
            return self._answer(job_id, "failed", f"There is no workflow {workflow_id!r}.")
        why = self._confirm(job_id, "workflow.delete",
                            Risk(WRITE, f"Delete workflow: {wf['name']}", f"id: {wf['id']}"))
        if why:
            return self._answer(job_id, "cancelled" if job_id in self._cancelled else "failed",
                                f"Not deleted: {why}.")
        try:
            removed = self.workflows.delete(workflow_id)
        except WorkflowError as e:
            return self._answer(job_id, "failed", f"Not deleted: {e}")
        self._answer(job_id, "done" if removed else "failed",
                     f"Deleted workflow {wf['name']}." if removed else "Nothing to delete.",
                     {"deleted": workflow_id} if removed else None)

    # ── workflows ────────────────────────────────────────────────────────────
    def _workflow_prepare(self, workflow_id: str, params: dict, job_mode: str) -> tuple[dict, str, str]:
        wf = self.workflows.get(workflow_id)
        if wf is None:
            raise WorkflowError(f"There is no workflow {workflow_id!r}.")
        text = self.workflows.render(wf, params)
        return wf, text, (LOCAL if job_mode == LOCAL else wf["mode"])

    def _workflow_from_phone(self, job_id: str, ref: dict, mode: str) -> None:
        try:
            wf, text, mode = self._workflow_prepare(ref["id"], ref.get("params") or {}, mode)
        except WorkflowError as e:
            return self._answer(job_id, "failed", f"Not started: {e}")
        self.store.audit(job_id, "workflow", f"{wf['id']} mode {mode}")
        with self._lock:
            self._launching.add(job_id)
        threading.Thread(target=self._guarded, args=(job_id, self._workflow_flow, wf, text, mode, "pwa"),
                         daemon=True, name=f"wf-{job_id[:6]}").start()

    def _workflow_flow(self, job_id: str, wf: dict, text: str, mode: str, channel: str) -> None:
        grants = [dict(g, why=g.get("why") or "Use " + g["tool"]
                       + (f" ({', '.join(g['actions'])})" if g.get("actions") else "")) for g in wf["grants"]]
        level = DANGER if any(g["risk"] == DANGER for g in grants) else WRITE
        details = f"{wf['description']}\n" if wf["description"] else ""
        details += "\n".join(f"{'DANGER ' if g['risk'] == DANGER else ''}{g['tool']}: {g['why']}" for g in grants)
        decision = self.gate.request(job_id, "workflow", Risk(level, f"Run workflow: {wf['name']}", details.strip()),
                                     cancelled=lambda: job_id in self._cancelled, type=approvals.WORKFLOW_START,
                                     grants=grants)
        self.store.audit(job_id, "tool", f"{decision} {level}: run workflow {wf['id']} "
                                         f"({len(grants)} grant(s))")
        if decision != approvals.APPROVED or job_id in self._cancelled:
            said = {approvals.EXPIRED: "no answer in time"}.get(decision, "it was not approved")
            return self._finish(job_id, "cancelled", f"The workflow did not start: {said}.")
        self._start(job_id, text, channel, mode, tools=wf["tools"])

    # ── approvals ────────────────────────────────────────────────────────────
    def _on_response(self, msg: dict) -> None:
        job_id, approval_id, device_id = msg.get("jobId"), msg.get("approvalId"), msg.get("deviceId")
        device = self.devices.get(device_id)
        job = self.store.get(job_id) if crypto.valid_id(job_id) else None
        if not device or not job or job.get("device_id") != device_id:
            return self.store.audit(str(job_id), "approval-reject", "unknown device or job")
        try:
            body = crypto.open_(device.key, crypto.C2L, device_id, job_id, "approval", msg.get("env"),
                                ref=approval_id)
        except crypto.CryptoError as e:
            self.store.audit(job_id, "approval-reject", f"bad_auth: {e}")
            return self._auth_alert(device)
        ts, decision = body.get("ts"), body.get("decision")
        if (decision not in ("approve", "deny") or not isinstance(ts, (int, float))
                or abs(ts - self._clock() * 1000) > CLOCK_SKEW_MS):
            return self.store.audit(job_id, "approval-reject", "malformed or stale")
        scope = body.get("scope") if body.get("scope") in (approvals.ONCE, approvals.JOB) else approvals.ONCE
        result = self.gate.resolve(approval_id, job_id, decision == "approve", scope)
        self.store.audit(job_id, "approval", f"{decision} (scope {scope}) -> {result}")

    @staticmethod
    def _approval_view(ap: approvals.Approval) -> dict:
        view = {"jobId": ap.job_id, "approvalId": ap.id, "tool": ap.tool, "risk": ap.risk.level,
                "summary": ap.risk.summary, "details": ap.risk.details, "expiresAt": int(ap.expires * 1000),
                "type": ap.type, "scopes": list(ap.scopes)}
        if ap.grants:
            view["grants"] = [dict(g) for g in ap.grants]
        if ap.step:
            view["step"] = dict(ap.step)
        return view

    def _announce_approval(self, ap: approvals.Approval) -> None:
        view = self._approval_view(ap)
        self._set_state(ap.job_id, "awaiting_approval")
        self.emit(ap.job_id, "approval_request", {k: v for k, v in view.items() if k != "jobId"})
        self._publish({"type": "approval", "action": "open", "approval": view})
        job = self.store.get(ap.job_id) or {}
        handoff = ap.type == approvals.HANDOFF
        if job.get("origin") != "local":
            self.send({"op": "notify", "urgent": True,
                       "text": f"{'Action needed' if handoff else 'Approval needed'}: {ap.risk.summary}\n"
                               f"Open the ULTRON app to {'continue or cancel' if handoff else 'approve or deny'}."})
        self._say(f"{'Action needed' if handoff else 'Approval needed'}: {ap.risk.summary[:SPEAK_SUMMARY]}",
                  "urgent")

    def _approval_settled(self, ap: approvals.Approval) -> None:
        self._publish({"type": "approval", "action": "closed",
                       "approval": {**self._approval_view(ap), "decision": ap.decision, "scope": ap.scope}})
        job = self.store.get(ap.job_id)
        if not job or job["state"] in TERMINAL:
            return
        said = {approvals.APPROVED: "Approved", approvals.DENIED: "Denied",
                approvals.EXPIRED: "No answer in time — denied", approvals.CANCELLED: "Cancelled"}
        word = said.get(ap.decision, "Not approved")
        if ap.decision == approvals.APPROVED and ap.scope == approvals.JOB:
            word = "Approved for the rest of this task"
        self._progress(ap.job_id, "progress", f"{word}: {ap.risk.summary}")
        self._set_state(ap.job_id, "running")

    # ── engine callbacks ─────────────────────────────────────────────────────
    def _job_of(self, tid: str) -> str | None:
        task = self.engine.get(tid) or {}
        return task.get("job_id")

    def _on_event(self, tid: str, kind: str, text: str) -> None:
        job_id = self._job_of(tid)
        if job_id and kind in ("progress", "tool") and text:
            self._progress(job_id, kind, text)

    def _on_notify(self, event: str, task: dict | None, text: str) -> None:
        job_id = (task or {}).get("job_id")
        if not job_id:
            return
        if event == "done":
            self._finish(job_id, "done", text or "Done.")
        elif event == "failed":
            self._finish(job_id, "failed", text or "The task failed.")
        elif event == "cancelled":
            self._finish(job_id, "cancelled", "Cancelled.")
        elif event == "waiting":
            self._progress(job_id, "progress", f"Waiting for a model: {text}"[:300])

    def _finish(self, job_id: str, state: str, text: str, data: dict | None = None, quiet: bool = False) -> None:
        job = self.store.get(job_id)
        if not job or job["state"] in TERMINAL:
            return
        text = (text or "").strip()[:EVENT_TEXT]
        self.store.set_state(job_id, state, result=text)
        self.store.audit(job_id, "finished", f"{state}: {text[:200]}")
        self._cancelled.discard(job_id)
        self.gate.end_job(job_id)
        with self._lock:
            self._launching.discard(job_id)
            self._held = [h for h in self._held if h[0] != job_id]
        if job["origin"] == "telegram":
            self.send({"op": "telegram", "chatId": job["chat_id"],
                       "text": (text or state)[:3500]})
        else:
            payload = {"status": state, "text": text or state}
            if data:
                payload["data"] = data
            self.emit(job_id, "result", payload, force=True)
            self.send({"op": "state", "jobId": job_id, "state": state})
        if job["origin"] == "pwa" and not quiet:
            self.send({"op": "notify", "urgent": False,
                       "text": f"Task {state}: {text[:200]}"})
        self._publish_job(job_id)
        if not quiet:
            self._say(text[:SPEAK_RESULT], "normal")
        self._send_status()

    # ── outgoing ─────────────────────────────────────────────────────────────
    def _publish_job(self, job_id: str) -> None:
        job = self.store.get(job_id)
        if not job:
            return
        event = {"type": "job", "jobId": job_id, "state": job["state"], "title": job["title"] or "",
                 "origin": job["origin"]}
        if job["state"] in TERMINAL:
            event["result"] = job["result"] or ""
        self._publish(event)

    def _set_state(self, job_id: str, state: str) -> None:
        job = self.store.get(job_id)
        if not job or job["state"] in TERMINAL:
            return
        self.store.set_state(job_id, state)
        if job["origin"] == "pwa":
            self.send({"op": "state", "jobId": job_id, "state": state})
        self._publish_job(job_id)

    def _progress(self, job_id: str, kind: str, text: str) -> None:
        self.emit(job_id, kind, {"text": text})
        self._publish({"type": "progress", "jobId": job_id, "kind": kind, "text": str(text)[:EVENT_TEXT]})

    def emit(self, job_id: str, kind: str, payload: dict, force: bool = False) -> None:
        job = self.store.get(job_id)
        if not job or job["origin"] != "pwa":
            return
        if not force and job["seq"] >= MAX_EVENTS - EVENT_RESERVE and kind in ("progress", "tool"):
            return
        device = self.devices.get(job["device_id"])
        if device is None:
            return
        if "text" in payload:
            payload = {**payload, "text": str(payload["text"])[:EVENT_TEXT]}
        seq = self.store.next_seq(job_id)
        env = crypto.seal(device.key, crypto.L2C, device.id, job_id, "event", payload, ref=str(seq))
        self.send({"op": "event", "jobId": job_id, "deviceId": device.id, "seq": seq, "kind": kind, "env": env})

    def _send_status(self) -> None:
        active = len(self.store.unfinished())
        self.send({"op": "status", "state": "busy" if active else "idle", "queueDepth": active})

    def _auth_alert(self, device) -> None:
        now = self._clock()
        if now - self._last_auth_alert < AUTH_ALERT_EVERY:
            return
        self._last_auth_alert = now
        self.send({"op": "notify", "urgent": True,
                   "text": f"A command for '{device.label}' failed authentication and was refused."})

    # ── Python API for the laptop UI (UPGRADE-CONTRACT §3) ───────────────────
    @property
    def paused(self) -> bool:
        return self._paused

    def set_paused(self, paused: bool) -> None:
        paused = bool(paused)
        with self._lock:
            changed = paused != self._paused
            self._paused = paused
            self.store.set_meta("paused", "1" if paused else "0")
        if not changed:
            return
        self.store.audit("", "paused" if paused else "resumed", "from the app or the laptop")
        self._publish({"type": "status", "paused": paused, "bridge_connected": self.bridge_connected})
        self._say("Paused" if paused else "Resumed", "normal")
        if not paused:
            self._release_held()
        self._send_status()

    def subscribe(self, fn):
        """fn(event) is called from worker threads; the returned function unsubscribes it."""
        with self._subs_lock:
            self._subs.append(fn)

        def unsubscribe() -> None:
            with self._subs_lock:
                if fn in self._subs:
                    self._subs.remove(fn)
        return unsubscribe

    def resolve_local(self, approval_id: str, decision: str, scope: str = approvals.ONCE) -> str:
        """The laptop user answers an approval: same gate, same rules as the phone (origin "local").
        Returns ok | unknown | mismatch | expired | invalid."""
        ap = self.gate.get(approval_id)
        if ap is None:
            return "unknown"
        if decision not in ("approve", "deny"):
            return "invalid"
        scope = scope if scope in (approvals.ONCE, approvals.JOB) else approvals.ONCE
        result = self.gate.resolve(approval_id, ap.job_id, decision == "approve", scope)
        self.store.audit(ap.job_id, "approval", f"{decision} (scope {scope}, at the laptop) -> {result}")
        return result

    def cancel_job(self, job_id: str) -> bool:
        return self._cancel(job_id, "the laptop")

    def run_workflow_local(self, workflow_id: str, params: dict | None = None, mode: str = AUTO) -> str:
        """Starts a workflow from the laptop UI. Returns the job id; its workflow_start approval and any
        later approvals appear through `subscribe` like any job's. Raises WorkflowError for bad input."""
        wf, text, mode = self._workflow_prepare(workflow_id, params or {}, mode)
        if len(self.store.unfinished()) >= MAX_ACTIVE_JOBS:
            raise WorkflowError("Too many tasks are running; try again shortly.")
        job_id = crypto.new_id()
        self._register(job_id, None, "local", wf["name"])
        self.store.audit(job_id, "accepted", f"laptop, workflow {wf['id']}, mode {mode}")
        with self._lock:
            self._launching.add(job_id)
        threading.Thread(target=self._guarded, args=(job_id, self._workflow_flow, wf, text, mode, "local"),
                         daemon=True, name=f"wf-{job_id[:6]}").start()
        return job_id

    def run_task_local(self, text: str, mode: str = AUTO) -> str:
        """Starts a plain task from the laptop UI (same as the phone's `run`). Returns the job id."""
        text = (text or "").strip()
        if not text or len(text) > MAX_TEXT:
            raise ValueError("the task must be 1-4000 characters")
        if len(self.store.unfinished()) >= MAX_ACTIVE_JOBS:
            raise RuntimeError("Too many tasks are running; try again shortly.")
        job_id = crypto.new_id()
        self._register(job_id, None, "local", text)
        self.store.audit(job_id, "accepted", f"laptop, mode {mode}")
        self._start(job_id, text, "local", LOCAL if mode == LOCAL else AUTO)
        return job_id

    def audit(self, job_id: str | None = None, limit: int = 100) -> list[dict]:
        return self.store.audit_log(job_id, limit)

    def _jobs_view(self, limit: int = 20, extra: bool = False) -> list[dict]:
        out = []
        for j in self.store.recent(limit):
            item = {"jobId": j["job_id"], "state": j["state"], "title": j["title"] or "",
                    "startedAt": int((j["created"] or 0) * 1000)}
            if j["finished"]:
                item["finishedAt"] = int(j["finished"] * 1000)
            if extra:
                item["origin"] = j["origin"]
                item["result"] = j["result"] or ""
            out.append(item)
        return out

    def _voice(self) -> dict:
        try:
            if self.voice_info:
                return dict(self.voice_info())
            owner = getattr(self.speak, "__self__", None)
            if owner is None:
                return {"enabled": self.speak is not None, "engine": ""}
            return {"enabled": bool(getattr(owner, "enabled", True)), "engine": str(getattr(owner, "engine", "") or "")}
        except Exception:
            return {"enabled": False, "engine": ""}

    def _models(self) -> dict:
        cached = self._models_cache
        if cached and time.monotonic() - cached[0] < 30:
            return dict(cached[1])
        found = {"cloud": False, "local": False, "copilot": False}
        try:
            from memory.config_manager import get_gemini_key
            found["cloud"] = bool(get_gemini_key())
        except Exception:
            pass
        try:
            from ultron_agent import router
            found["local"] = bool(router.local_provider_ids())
        except Exception:
            pass
        try:
            found["copilot"] = bool(copilot_code.find_cli())
        except Exception:
            pass
        self._models_cache = (time.monotonic(), found)
        return dict(found)

    def snapshot(self) -> dict:
        active = len(self.store.unfinished())
        try:
            workflows = self.workflows.list()
        except Exception:
            workflows = []
        return {
            "status": {"state": "busy" if active else "idle", "paused": self._paused,
                       "bridge_connected": self.bridge_connected, "version": __version__},
            "jobs": self._jobs_view(20, extra=True),
            "approvals": [self._approval_view(a) for a in self.gate.pending()],
            "devices": [{"id": d.id, "label": d.label, "status": d.status, "last_seen": d.last_seen}
                        for d in self.devices.list()],
            "workflows": workflows,
            "voice": self._voice(),
            "models": self._models(),
        }

    def _phone_snapshot(self) -> dict:
        keep = ("jobId", "approvalId", "type", "risk", "summary", "expiresAt")
        return {"version": __version__, "paused": self._paused, "voice": self._voice(), "models": self._models(),
                "pending": [{k: v for k, v in self._approval_view(a).items() if k in keep}
                            for a in self.gate.pending()],
                "jobs": self._jobs_view(20)}

    def shutdown(self) -> None:
        self.engine.shutdown(wait=2.0)
        self.store.close()
