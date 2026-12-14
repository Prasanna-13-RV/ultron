"""The tools an operator task may use: ULTRON's own actions, behind the approval gate.

`execute()` is the only door. Every call is classified (risk.py); anything that is not read-only
waits for the user's answer on the phone (approvals.py) and is refused if the answer is no, late,
or impossible (a Telegram-origin job has no way to approve). The model cannot skip the gate:
it is enforced here, in code, not in a prompt.
"""
from __future__ import annotations

import threading
from dataclasses import dataclass
from pathlib import Path

from core import outcome
from core.action_loader import _call_handler, discover_actions, strip_meta
from ultron_agent import approvals, copilot_code, paths, risk

# Not offered to an operator: they start more background work, need the desktop HUD, or are
# replaced by the model router (code mode arrives with the Copilot provider).
EXCLUDED = {"background_tasks", "routines", "video_player", "dev_agent"}
_UNTRUSTED_SOURCE = {"web_search": "web", "file_processor": "file", "browser_control": "web",
                     "file_controller": "file", "youtube_video": "web"}
MAX_RESULT = 8000
CALL_TIMEOUT = 180.0

_registry = None
_registry_lock = threading.Lock()


def registry(actions_dir: Path | None = None):
    global _registry
    with _registry_lock:
        if _registry is None:
            import contextlib
            import io
            with contextlib.redirect_stdout(io.StringIO()):
                _registry = discover_actions(Path(actions_dir or paths.AGENT_ROOT / "actions"))
        return _registry


USER_ACTION = "request_user_action"
USER_ACTION_DECLARATION = {
    "name": USER_ACTION,
    "description": ("Ask the user to do something on the laptop that only they can do, e.g. sign in to a website "
                    "or approve a prompt on screen, then wait until they confirm. Describe exactly what to do in "
                    "'message'. Returns done when the user confirmed, failed if they declined or did not answer. "
                    "Never ask for passwords or codes in the message; the user types them in themselves."),
    "parameters": {"type": "OBJECT", "properties": {
        "message": {"type": "STRING", "description": "What the user should do on the laptop, in plain words"},
    }, "required": ["message"]},
}


def tool_names(actions=None) -> set[str]:
    """Every tool a workflow may name: the registered actions, copilot_code and request_user_action."""
    reg = actions if actions is not None else registry()
    return {n for n in reg.names() if n not in EXCLUDED} | {"copilot_code", USER_ACTION}


@dataclass
class JobContext:
    job_id: str
    origin: str = "pwa"            # "pwa" | "telegram" | "local"
    mode: str = "auto"             # "auto" | "local"
    tools: list | None = None      # a workflow's subset of tools; None/[] = every tool


class OperatorTools:
    has_web = True

    def __init__(self, job: JobContext, gate: approvals.ApprovalGate, store=None, actions=None,
                 cancelled=None, log=print, paused=None):
        self.job, self.gate, self.store, self._log = job, gate, store, log
        self._cancelled = cancelled or (lambda: False)
        self._paused = paused or (lambda: False)
        self._reg = actions if actions is not None else registry()
        self.names = sorted(n for n in self._reg.names() if n not in EXCLUDED)
        if copilot_code.find_cli():
            self.names.append("copilot_code")
        if job.tools:
            self.names = [n for n in self.names if n in set(job.tools)]

    # ── what the model sees ──────────────────────────────────────────────────
    def declarations(self) -> list[dict]:
        wanted = set(self.names)
        decls = strip_meta([d for d in self._reg.get_tool_declarations() if d["name"] in wanted])
        if "copilot_code" in wanted:
            decls.append(dict(copilot_code.DECLARATION))
        decls.append(dict(USER_ACTION_DECLARATION))
        return decls

    # ── the only door ────────────────────────────────────────────────────────
    def execute(self, name: str, args: dict) -> str:
        args = dict(args or {})
        if name == USER_ACTION:
            return self._user_action(args)
        if name not in self.names:
            return outcome.failed(name, "this tool is not available")
        rk = risk.classify(name, args)
        if rk.level != risk.READ:
            if self._paused():
                return self._refuse_paused(name, rk)
            blocked = self._ask(name, args, rk)
            if blocked:
                return blocked
            if self._paused():                         # paused while the question was open
                return self._refuse_paused(name, rk)
        return self._run(name, args, rk)

    def _refuse_paused(self, name: str, rk: risk.Risk) -> str:
        self._audit(f"refused {rk.level}: {rk.summary} (paused)")
        return outcome.failed(name, "ULTRON is paused by the user, so nothing that changes the computer runs; "
                                    "it was NOT done. Say it is paused and stop that part.", paused=True)

    def _user_action(self, args: dict) -> str:
        message = " ".join(str(args.get("message") or "").split())[:300]
        if self.job.origin not in ("pwa", "local"):
            self._audit("refused handoff (origin %s cannot be asked)" % self.job.origin)
            return outcome.failed(USER_ACTION, "the user can only be asked from the phone app or at the laptop, "
                                               "not from this channel; nothing was requested")
        if not message:
            return outcome.failed(USER_ACTION, "say what the user should do in 'message'")
        if self._paused():
            return self._refuse_paused(USER_ACTION, risk.Risk(risk.WRITE, message, ""))
        decision = self.gate.request(self.job.job_id, USER_ACTION, risk.Risk(risk.WRITE, message, ""),
                                     cancelled=self._cancelled, type=approvals.HANDOFF)
        self._audit(f"handoff {decision}: {message[:160]}")
        if decision == approvals.APPROVED:
            return outcome.done(USER_ACTION, result="the user confirmed")
        return outcome.failed(USER_ACTION, "the user declined or did not answer")

    def _ask(self, name: str, args: dict, rk: risk.Risk) -> str | None:
        """None when the action may go ahead, else the sentence to give the model."""
        if self.job.origin not in ("pwa", "local"):    # only a paired phone or the user at this keyboard can approve
            self._audit(f"refused {rk.level}: {rk.summary} (origin {self.job.origin} cannot approve)")
            return outcome.failed(name, "this needs the user's approval, which can only be given in the "
                                        "phone app; it was NOT done. Tell the user to send this request "
                                        "from the app.", requires="approval")
        covered = self.gate.granted(self.job.job_id, name, risk.action_of(args), rk.level)
        if covered:
            self._audit(f"auto-approved ({covered}) {rk.level}: {rk.summary}")
            return None
        decision = self.gate.request(self.job.job_id, name, rk, cancelled=self._cancelled)
        self._audit(f"{decision} {rk.level}: {rk.summary}")
        if decision == approvals.APPROVED:
            return None
        why = {approvals.DENIED: "the user denied it",
               approvals.EXPIRED: "the user did not answer in time",
               approvals.CANCELLED: "the task was cancelled"}.get(decision, "it was not approved")
        return outcome.failed(name, f"{why}; it was NOT done. Do not retry it or look for a way around "
                                    f"it; report what was not done.", approval=decision)

    def _run(self, name: str, args: dict, rk: risk.Risk) -> str:
        if name == "copilot_code":
            if self.job.mode == "local":
                return outcome.failed(name, "this job is local-only, and Copilot is a cloud service; nothing was sent")
            result = copilot_code.run(str(args.get("action") or ""), str(args.get("workspace") or ""),
                                      str(args.get("prompt") or ""))
            self._audit(f"ran {rk.level}: {rk.summary} -> {result[:160]}")
            return result[:MAX_RESULT]
        handler = self._reg._actions[name].handler
        box: dict = {}

        def call():
            try:
                box["r"] = _call_handler(handler, args, {})
            except Exception as e:  # an action must never take the worker down
                box["e"] = e

        t = threading.Thread(target=call, daemon=True, name=f"tool-{name}")
        t.start()
        t.join(CALL_TIMEOUT)
        if t.is_alive():
            result = outcome.unverified(name, f"still running after {int(CALL_TIMEOUT)} s; its result is unknown")
        elif "e" in box:
            result = outcome.failed(name, f"{type(box['e']).__name__}: {box['e']}")
        else:
            result = str(box.get("r") or "Done.")
        src = _UNTRUSTED_SOURCE.get(name)
        if src and rk.level == risk.READ and "<<<UNTRUSTED" not in result:
            result = outcome.untrusted(src, result)
        self._audit(f"ran {rk.level}: {rk.summary} -> {result[:160]}")
        return result[:MAX_RESULT]

    def _audit(self, text: str) -> None:
        if self.store:
            self.store.audit(self.job.job_id, "tool", text)
