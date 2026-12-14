"""The approval gate: a risky action waits here until the user answers on the phone.

Nothing in this module trusts the model. A request is resolved only by `resolve()`, which the
runtime calls after it has authenticated a signed `approval` envelope from a paired device.
No answer within the timeout means DENIED.
"""
from __future__ import annotations

import threading
import time
from dataclasses import dataclass, field
from typing import Callable

from ultron_agent import crypto
from ultron_agent.risk import Risk

APPROVED, DENIED, EXPIRED, CANCELLED = "approved", "denied", "expired", "cancelled"
DEFAULT_TIMEOUT = 300.0


@dataclass
class Approval:
    id: str
    job_id: str
    tool: str
    risk: Risk
    expires: float                       # epoch seconds
    decision: str | None = None
    _event: threading.Event = field(default_factory=threading.Event, repr=False)


class ApprovalGate:
    def __init__(self, announce: Callable[[Approval], None], settled: Callable[[Approval], None] | None = None,
                 timeout: float = DEFAULT_TIMEOUT, clock=time.time):
        self._announce = announce
        self._settled = settled or (lambda _a: None)
        self._timeout = timeout
        self._clock = clock
        self._lock = threading.Lock()
        self._pending: dict[str, Approval] = {}

    def request(self, job_id: str, tool: str, risk: Risk,
                cancelled: Callable[[], bool] | None = None) -> str:
        """Blocks the calling (worker) thread. Returns approved / denied / expired / cancelled."""
        ap = Approval(id=crypto.new_id(), job_id=job_id, tool=tool, risk=risk,
                      expires=self._clock() + self._timeout)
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

    def _settle(self, ap: Approval, decision: str) -> bool:
        with self._lock:
            if ap.decision is not None:
                return False
            ap.decision = decision
        ap._event.set()
        return True

    def resolve(self, approval_id: str, job_id: str, approve: bool) -> str:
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
        return "ok" if self._settle(ap, APPROVED if approve else DENIED) else "unknown"

    def cancel_job(self, job_id: str) -> None:
        with self._lock:
            mine = [a for a in self._pending.values() if a.job_id == job_id]
        for ap in mine:
            self._settle(ap, CANCELLED)

    def pending(self, job_id: str | None = None) -> list[Approval]:
        with self._lock:
            return [a for a in self._pending.values() if job_id is None or a.job_id == job_id]
