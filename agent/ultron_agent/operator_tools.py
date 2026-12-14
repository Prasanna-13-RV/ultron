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


@dataclass
class JobContext:
    job_id: str
    origin: str = "pwa"            # "pwa" | "telegram" | "local"
    mode: str = "auto"             # "auto" | "local"


class OperatorTools:
    has_web = True

    def __init__(self, job: JobContext, gate: approvals.ApprovalGate, store=None, actions=None,
                 cancelled=None, log=print):
        self.job, self.gate, self.store, self._log = job, gate, store, log
        self._cancelled = cancelled or (lambda: False)
        self._reg = actions if actions is not None else registry()
        self.names = sorted(n for n in self._reg.names() if n not in EXCLUDED)
        if copilot_code.find_cli():
            self.names.append("copilot_code")

    # ── what the model sees ──────────────────────────────────────────────────
    def declarations(self) -> list[dict]:
        wanted = set(self.names)
        decls = strip_meta([d for d in self._reg.get_tool_declarations() if d["name"] in wanted])
        if "copilot_code" in wanted:
            decls.append(dict(copilot_code.DECLARATION))
        return decls

    # ── the only door ────────────────────────────────────────────────────────
    def execute(self, name: str, args: dict) -> str:
        args = dict(args or {})
        if name not in self.names:
            return outcome.failed(name, "this tool is not available")
        rk = risk.classify(name, args)
        if rk.level != risk.READ:
            blocked = self._ask(name, rk)
            if blocked:
                return blocked
        return self._run(name, args, rk)

    def _ask(self, name: str, rk: risk.Risk) -> str | None:
        """None when the action may go ahead, else the sentence to give the model."""
        if self.job.origin not in ("pwa", "local"):    # only a paired phone or the user at this keyboard can approve
            self._audit(f"refused {rk.level}: {rk.summary} (origin {self.job.origin} cannot approve)")
            return outcome.failed(name, "this needs the user's approval, which can only be given in the "
                                        "phone app; it was NOT done. Tell the user to send this request "
                                        "from the app.", requires="approval")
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
