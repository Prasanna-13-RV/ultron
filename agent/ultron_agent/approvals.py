"""The approval gate: a risky action waits here until the user answers on the phone (or at the laptop).

Nothing in this module trusts the model. A request is resolved only by `resolve()`, which the
runtime calls after it has authenticated a signed `approval` envelope from a paired device (or the
user clicked in the laptop UI). No answer within the timeout means DENIED.

Three kinds of request (`type`):
    approve         a tool call that is not read-only. May be answered "once" or, for `write` level
                    only, "job" = every later `write` call in the same job is approved too.
    handoff         "do something on the laptop (sign in…), then tell me to continue". Never scoped.
    workflow_start  shown once when a workflow starts; approving it grants exactly its `grants`
                    for that job (a grant with risk "danger" is the only way `danger` skips asking).
"""
from __future__ import annotations

import threading
import time
from dataclasses import dataclass, field
from typing import Callable

from ultron_agent import crypto
from ultron_agent.risk import DANGER, WRITE, Risk

APPROVED, DENIED, EXPIRED, CANCELLED = "approved", "denied", "expired", "cancelled"
DEFAULT_TIMEOUT = 300.0
APPROVE, HANDOFF, WORKFLOW_START = "approve", "handoff", "workflow_start"
TYPES = (APPROVE, HANDOFF, WORKFLOW_START)
ONCE, JOB = "once", "job"


@dataclass
class Approval:
    id: str
    job_id: str
    tool: str
    risk: Risk
    expires: float                       # epoch seconds
    decision: str | None = None
    type: str = APPROVE
    scopes: list = field(default_factory=lambda: [ONCE])
    grants: list | None = None
    step: dict | None = None
    scope: str = ONCE                    # the scope the user answered with (once unless "job" was accepted)
    _event: threading.Event = field(default_factory=threading.Event, repr=False)


def _clean_grants(grants) -> list[dict]:
    out = []
    for g in grants or []:
        if not isinstance(g, dict) or not g.get("tool"):
            continue
        item = {"tool": str(g["tool"]), "risk": DANGER if g.get("risk") == DANGER else WRITE}
        actions = g.get("actions")
        if isinstance(actions, (list, tuple)) and actions:
            item["actions"] = [str(a).strip().lower() for a in actions if str(a).strip()]
        if g.get("why"):
            item["why"] = str(g["why"])
        out.append(item)
    return out


class ApprovalGate:
    def __init__(self, announce: Callable[[Approval], None], settled: Callable[[Approval], None] | None = None,
                 timeout: float = DEFAULT_TIMEOUT, clock=time.time):
        self._announce = announce
        self._settled = settled or (lambda _a: None)
        self._timeout = timeout
        self._clock = clock
        self._lock = threading.Lock()
        self._pending: dict[str, Approval] = {}
        self._job_scope: set[str] = set()                # jobs whose `write` calls are approved
        self._job_grants: dict[str, list[dict]] = {}     # job -> grants from an approved workflow_start

    def request(self, job_id: str, tool: str, risk: Risk,
                cancelled: Callable[[], bool] | None = None, type: str = APPROVE,
                scopes=None, grants=None, step: dict | None = None) -> str:
        """Blocks the calling (worker) thread. Returns approved / denied / expired / cancelled."""
        type = type if type in TYPES else APPROVE
        offered = [ONCE] + ([JOB] if type == APPROVE and risk.level == WRITE else [])
        if scopes is not None:
            offered = [s for s in offered if s in scopes] or [ONCE]
        ap = Approval(id=crypto.new_id(), job_id=job_id, tool=tool, risk=risk,
                      expires=self._clock() + self._timeout, type=type, scopes=offered,
                      grants=_clean_grants(grants) if type == WORKFLOW_START else None,
                      step=dict(step) if isinstance(step, dict) else None)
        with self._lock:
            self._pending[ap.id] = ap
        try:
            self._announce(ap)
            while not ap._event.wait(0.25):
                if cancelled and cancelled():
                    self._settle(ap, CANCELLED)
                elif self._clock() >= ap.expires:
                    self._settle(ap, EXPIRED)
            return ap.decision or DENIED
        finally:
            with self._lock:
                self._pending.pop(ap.id, None)
            try:
                self._settled(ap)
            except Exception:
                pass

    def _settle(self, ap: Approval, decision: str, scope: str = ONCE) -> bool:
        with self._lock:
            if ap.decision is not None:
                return False
            ap.decision = decision
            if decision == APPROVED:
                if scope == JOB and JOB in ap.scopes:
                    ap.scope = JOB
                    self._job_scope.add(ap.job_id)
                if ap.type == WORKFLOW_START and ap.grants:
                    self._job_grants.setdefault(ap.job_id, []).extend(ap.grants)
        ap._event.set()
        return True

    def resolve(self, approval_id: str, job_id: str, approve: bool, scope: str = ONCE) -> str:
        """Called only after the answer's signature was verified. Single use."""
        with self._lock:
            ap = self._pending.get(approval_id)
        if ap is None:
            return "unknown"
        if ap.job_id != job_id:
            return "mismatch"
        if self._clock() >= ap.expires:
            self._settle(ap, EXPIRED)
            return "expired"
        return "ok" if self._settle(ap, APPROVED if approve else DENIED, scope) else "unknown"

    def cancel_job(self, job_id: str) -> None:
        with self._lock:
            mine = [a for a in self._pending.values() if a.job_id == job_id]
        for ap in mine:
            self._settle(ap, CANCELLED)

    def pending(self, job_id: str | None = None) -> list[Approval]:
        with self._lock:
            return [a for a in self._pending.values() if job_id is None or a.job_id == job_id]

    def get(self, approval_id: str) -> Approval | None:
        with self._lock:
            return self._pending.get(approval_id)

    # ── what an earlier answer already covers ────────────────────────────────
    def granted(self, job_id: str, tool: str, action: str, level: str) -> str | None:
        """Why this call needs no new question ("job scope" / "workflow grant"), else None.
        `danger` is covered only by a workflow grant that names it as danger."""
        action = (action or "").strip().lower()
        with self._lock:
            if level == WRITE and job_id in self._job_scope:
                return "job scope"
            if level not in (WRITE, DANGER):
                return None
            for g in self._job_grants.get(job_id, []):
                if g["tool"] != tool or (g.get("actions") and action not in g["actions"]):
                    continue
                if level == DANGER and g["risk"] != DANGER:
                    continue
                return "workflow grant"
        return None

    def end_job(self, job_id: str) -> None:
        with self._lock:
            self._job_scope.discard(job_id)
            self._job_grants.pop(job_id, None)
