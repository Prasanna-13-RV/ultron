"""Run a task on this computer from the command line — no phone, no cloud, no GUI.

Approvals are asked on the console. This is the Phase 1 headless entry point and the quickest
way to try the operator: `python -m ultron_agent run "list the files in my Downloads folder"`.
"""
from __future__ import annotations

import threading
import time

from ultron_agent import approvals, crypto, paths
from ultron_agent.jobstore import JobStore
from ultron_agent.operator_tools import JobContext, OperatorTools
from ultron_agent.router import AUTO, LOCAL, Router
from ultron_agent.runtime import OperatorEngine


def run_local(text: str, mode: str = AUTO, router: Router | None = None, ask_console=input,
              out=print, timeout: float = 1800.0) -> tuple[str, str]:
    """Returns (status, result text)."""
    router = router or Router()
    store = JobStore()
    job_id = crypto.new_id()
    done = threading.Event()
    box: dict = {}

    def announce(ap: approvals.Approval) -> None:
        out(f"\n[approval needed: {ap.risk.level.upper()}] {ap.risk.summary}\n{ap.risk.details}")

        def ask():
            answer = ask_console("Allow? [y/N] ").strip().lower()
            gate.resolve(ap.id, ap.job_id, answer in ("y", "yes"))
        threading.Thread(target=ask, daemon=True).start()

    gate = approvals.ApprovalGate(announce)

    def tools_factory(task, _profile):
        return OperatorTools(JobContext(job_id, "local", mode), gate, store)

    def on_event(_tid, kind, text):
        if kind in ("progress", "tool") and text:
            out(f"  {'->' if kind == 'tool' else '-'} {text}")

    def notify(event, _task, result):
        if event in ("done", "failed", "cancelled"):
            box["status"], box["text"] = event, result
            done.set()

    engine = OperatorEngine(paths.tasks_dir(), paths.reports_dir(), [paths.AGENT_ROOT / "agents"],
                            notify=notify, tools_factory=tools_factory,
                            ask_fn=lambda s, t, d: router.ask(s, t, d, mode),
                            on_event=on_event, max_parallel=1, log=lambda *_: None)
    engine._tl.mode = mode      # the worker thread sets its own from the task; this covers a scripted run
    try:
        engine.start(text, agent="operator", deliver="silent", origin="local",
                     extra={"job_id": job_id, "channel": "local", "mode": mode})
        deadline = time.time() + timeout
        while not done.wait(0.5):
            if time.time() > deadline:
                return "failed", "timed out"
        return box["status"], box["text"]
    finally:
        engine.shutdown()
        store.close()
