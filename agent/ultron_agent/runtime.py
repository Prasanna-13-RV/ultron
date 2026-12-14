"""The runtime: turns bridge messages into authenticated, approved, audited work.

    bridge --job--> verify device + signature + freshness + replay --> engine (operator agent)
    engine/tools --events--> encrypt for the device --> bridge --> phone
    phone --approval (signed)--> gate.resolve --> the waiting tool call continues or is refused

Nothing the cloud or the model says can skip a check in here.
"""
from __future__ import annotations

import threading
import time
import traceback

from core.tasks.engine import TaskEngine
from ultron_agent import __version__, approvals, crypto, paths
from ultron_agent.devices import DeviceRegistry
from ultron_agent.jobstore import TERMINAL, JobStore
from ultron_agent.operator_tools import JobContext, OperatorTools
from ultron_agent.router import AUTO, LOCAL, Router

CLOCK_SKEW_MS = 15 * 60 * 1000
MAX_TEXT = 4000
MAX_ACTIVE_JOBS = 8
MAX_EVENTS = 200
EVENT_RESERVE = 10            # the last slots are kept for the result
EVENT_TEXT = 6000
AUTH_ALERT_EVERY = 600        # seconds between "failed authentication" alerts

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


class Runtime:
    def __init__(self, send, devices: DeviceRegistry | None = None, store: JobStore | None = None,
                 router: Router | None = None, approval_timeout: float = approvals.DEFAULT_TIMEOUT,
                 clock=time.time, actions=None, engine: TaskEngine | None = None, log=print):
        self.send_raw = send
        self.devices = devices or DeviceRegistry()
        self.store = store or JobStore()
        self.router = router or Router()
        self._clock = clock
        self._actions = actions
        self._log = log
        self._lock = threading.RLock()
        self._cancelled: set[str] = set()
        self._last_auth_alert = 0.0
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
                         mode=task.get("mode", AUTO))
        return OperatorTools(job, self.gate, self.store, actions=self._actions,
                             cancelled=lambda j=job.job_id: j in self._cancelled, log=self._log)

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
        self.send({"op": "ready", "core": __version__})
        for job in self.store.unfinished():
            if job and not job.get("task_id"):          # the core stopped between accepting and starting
                self._finish(job["job_id"], "failed", "The agent restarted before this task started.")
        self._send_status()

    # ── jobs ─────────────────────────────────────────────────────────────────
    def _ack(self, job_id, accepted: bool, code: str | None = None) -> None:
        msg = {"op": "ack", "jobId": job_id, "accepted": accepted}
        if code:
            msg["errorCode"] = code
        self.send(msg)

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
        if len(self.store.unfinished()) >= MAX_ACTIVE_JOBS:
            return self._ack(job_id, False, "bad_request")

        mode = LOCAL if body.get("mode") == LOCAL else AUTO
        self.store.register(job_id, device_id, "pwa")
        self.devices.touch(device_id)
        self.store.audit(job_id, "accepted", f"device {device.label!r}, mode {mode}")
        self._ack(job_id, True)
        self._start(job_id, text.strip(), "pwa", mode)

    def _on_telegram_job(self, msg: dict) -> None:
        job_id, text = msg["jobId"], msg.get("text")
        chat = str(msg.get("chatId") or "")
        if not isinstance(text, str) or not text.strip() or not chat or self.store.get(job_id):
            return
        if len(self.store.unfinished()) >= MAX_ACTIVE_JOBS:
            return self.send({"op": "telegram", "chatId": chat, "text": "Too many tasks running; try again shortly."})
        self.store.register(job_id, None, "telegram", chat)
        self.store.audit(job_id, "accepted", f"telegram chat {chat}")
        note = ("[CHANNEL] This came from Telegram. You may only read, search and look things up; "
                "anything that changes the computer is refused here and must be sent from the app.\n\n")
        self._start(job_id, note + text.strip()[:MAX_TEXT], "telegram", AUTO)

    def _start(self, job_id: str, text: str, channel: str, mode: str) -> None:
        try:
            task = self.engine.start(text, agent="operator", deliver="silent", origin="phone",
                                     extra={"job_id": job_id, "channel": channel, "mode": mode})
        except Exception as e:
            return self._finish(job_id, "failed", f"Could not start the task: {e}")
        self.store.set_state(job_id, "running", task_id=task["id"])
        self._send_status()

    def _on_cancel(self, msg: dict) -> None:
        job_id = msg.get("jobId")
        job = self.store.get(job_id) if crypto.valid_id(job_id) else None
        if not job or job["state"] in TERMINAL:
            return
        self._cancelled.add(job_id)
        self.gate.cancel_job(job_id)
        if job.get("task_id"):
            self.engine.cancel(job["task_id"])
        self.store.audit(job_id, "cancel", "requested from the phone")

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
        result = self.gate.resolve(approval_id, job_id, decision == "approve")
        self.store.audit(job_id, "approval", f"{decision} -> {result}")

    def _announce_approval(self, ap: approvals.Approval) -> None:
        self._set_state(ap.job_id, "awaiting_approval")
        self.emit(ap.job_id, "approval_request", {
            "approvalId": ap.id, "tool": ap.tool, "risk": ap.risk.level, "summary": ap.risk.summary,
            "details": ap.risk.details, "expiresAt": int(ap.expires * 1000)})
        self.send({"op": "notify", "urgent": True,
                   "text": f"Approval needed: {ap.risk.summary}\nOpen the ULTRON app to approve or deny."})

    def _approval_settled(self, ap: approvals.Approval) -> None:
        job = self.store.get(ap.job_id)
        if not job or job["state"] in TERMINAL:
            return
        said = {approvals.APPROVED: "Approved", approvals.DENIED: "Denied",
                approvals.EXPIRED: "No answer in time — denied", approvals.CANCELLED: "Cancelled"}
        self.emit(ap.job_id, "progress", {"text": f"{said.get(ap.decision, 'Not approved')}: {ap.risk.summary}"})
        self._set_state(ap.job_id, "running")

    # ── engine callbacks ─────────────────────────────────────────────────────
    def _job_of(self, tid: str) -> str | None:
        task = self.engine.get(tid) or {}
        return task.get("job_id")

    def _on_event(self, tid: str, kind: str, text: str) -> None:
        job_id = self._job_of(tid)
        if job_id and kind in ("progress", "tool") and text:
            self.emit(job_id, kind, {"text": text})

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
            self.emit(job_id, "progress", {"text": f"Waiting for a model: {text}"[:300]})

    def _finish(self, job_id: str, state: str, text: str) -> None:
        job = self.store.get(job_id)
        if not job or job["state"] in TERMINAL:
            return
        text = (text or "").strip()[:EVENT_TEXT]
        self.store.set_state(job_id, state)
        self.store.audit(job_id, "finished", f"{state}: {text[:200]}")
        self._cancelled.discard(job_id)
        if job["origin"] == "telegram":
            self.send({"op": "telegram", "chatId": job["chat_id"],
                       "text": (text or state)[:3500]})
        else:
            self.emit(job_id, "result", {"status": state, "text": text or state}, force=True)
            self.send({"op": "state", "jobId": job_id, "state": state})
        if job["origin"] == "pwa":
            self.send({"op": "notify", "urgent": False,
                       "text": f"Task {state}: {text[:200]}"})
        self._send_status()

    # ── outgoing ─────────────────────────────────────────────────────────────
    def _set_state(self, job_id: str, state: str) -> None:
        job = self.store.get(job_id)
        if not job or job["state"] in TERMINAL or job["origin"] != "pwa":
            return
        self.store.set_state(job_id, state)
        self.send({"op": "state", "jobId": job_id, "state": state})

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

    def shutdown(self) -> None:
        self.engine.shutdown(wait=2.0)
        self.store.close()
