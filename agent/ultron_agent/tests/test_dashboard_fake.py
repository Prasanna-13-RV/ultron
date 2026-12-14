"""A fake Runtime that implements exactly the contract §3 shapes, plus a demo server for looking at the UI.

Run the demo:  python -m ultron_agent.tests.test_dashboard_fake <port> <url-file>
(serves the dashboard against sample data with a trickle of live events; Ctrl+C or Stop-Process to quit).
"""
from __future__ import annotations

import copy
import threading
import time


def _ms(offset_s: float = 0.0) -> int:
    return int((time.time() + offset_s) * 1000)


def sample_workflows() -> list[dict]:
    return [
        {"id": "defects-to-excel", "name": "Defects → Excel", "icon": "table", "mode": "auto",
         "description": "Reads the open defects from a ticket site and writes them into an Excel sheet.",
         "params": [
             {"key": "url", "label": "Ticket list address", "type": "text", "required": True, "default": ""},
             {"key": "folder", "label": "Save the sheet in", "type": "folder", "required": True, "default": ""},
             {"key": "limit", "label": "Maximum tickets", "type": "number", "required": False, "default": "50"},
             {"key": "sev", "label": "Severity", "type": "choice", "required": True, "default": "high",
              "choices": ["all", "high", "critical"]}],
         "prompt": "SECRET-PROMPT {{url}}", "tools": ["web_session", "excel_writer"],
         "grants": [{"tool": "web_session", "actions": ["open", "read", "click"], "risk": "write", "why": "Browse the ticket site"},
                    {"tool": "excel_writer", "risk": "write", "why": "Create the Excel file"}],
         "schedule": None},
        {"id": "morning-brief", "name": "Morning brief", "icon": "mail", "mode": "local",
         "description": "Summarises yesterday's mail and today's calendar into one note.",
         "params": [], "prompt": "Brief me.", "tools": [],
         "grants": [{"tool": "mail_reader", "risk": "write", "why": "Read your inbox"}], "schedule": None},
        {"id": "tidy-downloads", "name": "Tidy downloads", "icon": "file", "mode": "auto",
         "description": "Sorts the Downloads folder into dated sub-folders.",
         "params": [{"key": "folder", "label": "Folder", "type": "folder", "required": True, "default": ""}],
         "prompt": "Tidy {{folder}}", "tools": [],
         "grants": [{"tool": "file_ops", "actions": ["move"], "risk": "danger", "why": "Move files between folders"}],
         "schedule": None},
    ]


def sample_snapshot() -> dict:
    return {
        "status": {"state": "busy", "paused": False, "bridge_connected": True, "version": "1.1.0"},
        "jobs": [
            {"jobId": "job-run-0001", "state": "running", "title": "Summarise the Q3 defect backlog", "startedAt": _ms(-95)},
            {"jobId": "job-wait-0002", "state": "awaiting_approval", "title": "Rename invoices in Documents", "startedAt": _ms(-310)},
            {"jobId": "job-done-0003", "state": "done", "title": "What is on my calendar tomorrow?", "startedAt": _ms(-3600), "finishedAt": _ms(-3570)},
            {"jobId": "job-done-0004", "state": "done", "title": "Export the sales sheet to PDF", "startedAt": _ms(-7200), "finishedAt": _ms(-7100)},
            {"jobId": "job-fail-0005", "state": "failed", "title": "Download the vendor report", "startedAt": _ms(-9000), "finishedAt": _ms(-8950)},
            {"jobId": "job-canc-0006", "state": "cancelled", "title": "Clean the temp folder", "startedAt": _ms(-86400 * 2), "finishedAt": _ms(-86400 * 2 + 20)},
        ],
        "approvals": [
            {"approvalId": "appr-write-1", "jobId": "job-wait-0002", "tool": "file_ops", "risk": "write", "type": "approve",
             "summary": "Rename 14 files in C:\\Users\\you\\Documents\\Invoices",
             "details": "invoice_001.pdf -> 2026-10-03_acme_001.pdf\ninvoice_002.pdf -> 2026-10-04_acme_002.pdf\n… 12 more",
             "expiresAt": _ms(272), "scopes": ["once", "job"], "step": {"n": 2, "of": 5, "title": "Rename files"}},
            {"approvalId": "appr-danger-2", "jobId": "job-run-0001", "tool": "shell", "risk": "danger", "type": "approve",
             "summary": "Run a PowerShell command that deletes files",
             "details": "Remove-Item -Recurse -Force C:\\Users\\you\\Downloads\\old-exports", "expiresAt": _ms(118), "scopes": ["once"]},
            {"approvalId": "appr-hand-3", "jobId": "job-run-0001", "tool": "request_user_action", "risk": "write", "type": "handoff",
             "summary": "Sign in to the ticket site in the browser window, then press Continue.",
             "details": "", "expiresAt": _ms(240), "scopes": ["once"]},
        ],
        "devices": [
            {"id": "dev-1", "label": "Pixel 8", "status": "active", "last_seen": time.time() - 40},
            {"id": "dev-2", "label": "iPhone (work)", "status": "pending", "last_seen": 0.0},
        ],
        "workflows": sample_workflows(),
        "voice": {"enabled": True, "engine": "windows-sapi"},
        "models": {"cloud": True, "local": False, "copilot": True},
    }


class FakeSpeaker:
    def __init__(self):
        self.enabled = True
        self.engine = "fake"

    def set_enabled(self, value: bool) -> None:
        self.enabled = value

    def say(self, text, priority="normal"):  # runtime.speak
        pass


class FakeWorkflowStore:
    def __init__(self, defs):
        self._defs = {d["id"]: d for d in defs}

    def list(self):
        return list(self._defs.values())

    def get(self, workflow_id):
        return copy.deepcopy(self._defs.get(workflow_id))


class FakeRuntime:
    """Implements Runtime §3: snapshot/subscribe/resolve_local/cancel_job/run_workflow_local/set_paused/audit/.workflows/.speak."""

    def __init__(self, snapshot: dict | None = None, voice: bool = True):
        self._snap = snapshot if snapshot is not None else sample_snapshot()
        self.workflows = FakeWorkflowStore(self._snap.get("workflows", []))
        self.speaker = FakeSpeaker() if voice else None
        self.speak = self.speaker.say if voice else None
        self.calls: list[tuple] = []
        self.subscribers: list = []
        self.unsubscribed = 0
        self.resolve_result = "ok"
        self.cancel_result = True
        self.audit_rows = [
            {"at": time.time() - 90, "job_id": "job-run-0001", "kind": "received", "detail": "pwa"},
            {"at": time.time() - 80, "job_id": "job-run-0001", "kind": "tool", "detail": "web_search: defect backlog"},
            {"at": time.time() - 60, "job_id": "job-run-0001", "kind": "approval", "detail": "approve -> ok"},
        ]
        self._lock = threading.Lock()

    def snapshot(self):
        self.calls.append(("snapshot",))
        return copy.deepcopy(self._snap)

    def subscribe(self, fn):
        with self._lock:
            self.subscribers.append(fn)

        def unsubscribe():
            with self._lock:
                if fn in self.subscribers:
                    self.subscribers.remove(fn)
                    self.unsubscribed += 1
        return unsubscribe

    def emit(self, event: dict) -> None:
        with self._lock:
            subs = list(self.subscribers)
        for fn in subs:
            fn(event)

    def resolve_local(self, approval_id, decision, scope="once"):
        self.calls.append(("resolve_local", approval_id, decision, scope))
        return self.resolve_result

    def cancel_job(self, job_id):
        self.calls.append(("cancel_job", job_id))
        return self.cancel_result

    def run_workflow_local(self, workflow_id, params, mode="auto"):
        self.calls.append(("run_workflow_local", workflow_id, dict(params), mode))
        return "job-new-0007"

    def set_paused(self, paused):
        self.calls.append(("set_paused", paused))
        self._snap["status"]["paused"] = bool(paused)

    def audit(self, job_id=None, limit=100):
        self.calls.append(("audit", job_id, limit))
        rows = [r for r in self.audit_rows if job_id is None or r["job_id"] == job_id]
        return rows[:limit]


def _demo(port: int, url_file: str) -> None:
    import asyncio
    import os
    import random
    import tempfile

    os.environ["ULTRON_HOME"] = tempfile.mkdtemp(prefix="ultron-demo-", dir=os.path.dirname(os.path.abspath(url_file)))
    os.environ["ULTRON_NO_WINDOW"] = "1"
    from ultron_agent.dashboard import attach
    from ultron_agent.link import Link

    rt = FakeRuntime()
    link = Link(lambda m: None, port=port)
    url = attach(link, rt)
    with open(url_file, "w", encoding="utf-8") as fh:
        fh.write(url)

    def trickle():
        time.sleep(6)
        steps = [
            {"type": "progress", "jobId": "job-run-0001", "kind": "tool", "text": "web_search: Q3 defect backlog by severity"},
            {"type": "progress", "jobId": "job-run-0001", "kind": "progress", "text": "Found 38 open defects. Grouping by component."},
            {"type": "progress", "jobId": "job-wait-0002", "kind": "tool", "text": "file_ops list C:\\Users\\you\\Documents\\Invoices"},
            {"type": "job", "jobId": "job-new-0008", "state": "running", "title": "Draft a reply to the vendor"},
            {"type": "progress", "jobId": "job-new-0008", "kind": "progress", "text": "Reading the last three messages in the thread."},
        ]
        for ev in steps:
            rt.emit(ev)
            time.sleep(random.uniform(2, 4))

    threading.Thread(target=trickle, daemon=True).start()
    asyncio.run(link.serve())


if __name__ == "__main__":
    import sys
    _demo(int(sys.argv[1]), sys.argv[2])
