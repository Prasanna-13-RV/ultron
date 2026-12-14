"""Test doubles: fake actions, a fake phone that speaks the real protocol, and a polling helper."""
from __future__ import annotations

import os
import tempfile
import threading
import time
from pathlib import Path
from types import SimpleNamespace

from ultron_agent import crypto, operator_tools, paths
from ultron_agent.devices import DeviceRegistry
from ultron_agent.jobstore import JobStore
from ultron_agent.router import Router, ScriptedModel
from ultron_agent.runtime import Runtime
from ultron_agent.workflows import WorkflowStore


def wait_for(cond, timeout: float = 15.0, step: float = 0.05):
    end = time.time() + timeout
    while time.time() < end:
        value = cond()
        if value:
            return value
        time.sleep(step)
    raise AssertionError("timed out waiting for condition")


class FakeActions:
    """Quacks like core.action_loader.ActionRegistry. Records every handler call."""

    def __init__(self, handlers: dict):
        self.calls: list[tuple[str, dict]] = []
        self._actions = {}
        for name, fn in handlers.items():
            self._actions[name] = SimpleNamespace(
                name=name, handler=self._wrap(name, fn), valid=True, description=f"{name} tool",
                parameters={"type": "OBJECT", "properties": {"action": {"type": "STRING"},
                                                              "path": {"type": "STRING"}}})

    def _wrap(self, name, fn):
        def handler(parameters):
            self.calls.append((name, dict(parameters)))
            return fn(parameters)
        return handler

    def names(self):
        return set(self._actions)

    def get_tool_declarations(self):
        return [{"name": n, "description": r.description, "parameters": r.parameters}
                for n, r in self._actions.items()]


class Phone:
    """A paired phone: builds real encrypted jobs/approvals and decrypts the events it receives."""

    def __init__(self, runtime: Runtime, device, outbox: list):
        self.rt, self.device, self.outbox = runtime, device, outbox

    def send_job(self, text: str, mode: str = "auto", job_id: str | None = None, ts: int | None = None,
                 key: bytes | None = None, device_id: str | None = None, origin: str = "pwa",
                 op: str | None = None, **extra) -> str:
        job_id = job_id or crypto.new_id()
        now = int(time.time() * 1000)
        payload = {"text": text, "ts": ts or now, "mode": mode, **extra}
        if op is not None:
            payload["op"] = op
        env = crypto.seal(key or self.device.key, crypto.C2L, self.device.id, job_id, "job", payload)
        self.rt.handle({"op": "job", "jobId": job_id, "deviceId": device_id or self.device.id, "origin": origin,
                        "createdAt": now, "expiresAt": now + 600_000, "env": env})
        return job_id

    def control(self, op: str, **extra) -> str:
        """A control job (workflow.list, snapshot, pause…); the text is just a label, like the PWA sends."""
        return self.send_job(op, op=op, **extra)

    def respond(self, job_id: str, approval_id: str, decision: str, key: bytes | None = None,
                scope: str | None = None) -> None:
        payload = {"decision": decision, "ts": int(time.time() * 1000)}
        if scope is not None:
            payload["scope"] = scope
        env = crypto.seal(key or self.device.key, crypto.C2L, self.device.id, job_id, "approval",
                          payload, ref=approval_id)
        self.rt.handle({"op": "response", "jobId": job_id, "approvalId": approval_id,
                        "deviceId": self.device.id, "env": env})

    def messages(self, op: str, job_id: str | None = None) -> list[dict]:
        return [m for m in list(self.outbox) if m.get("op") == op and (job_id is None or m.get("jobId") == job_id)]

    def events(self, job_id: str) -> list[tuple[str, dict]]:
        out = []
        for m in self.messages("event", job_id):
            out.append((m["kind"], crypto.open_(self.device.key, crypto.L2C, self.device.id, job_id, "event",
                                                m["env"], ref=str(m["seq"]))))
        return out

    def result(self, job_id: str) -> dict | None:
        for kind, body in self.events(job_id):
            if kind == "result":
                return body
        return None

    def approval_request(self, job_id: str) -> dict | None:
        for kind, body in self.events(job_id):
            if kind == "approval_request":
                return body
        return None

    def state(self, job_id: str) -> str | None:
        states = [m["state"] for m in self.messages("state", job_id)]
        return states[-1] if states else None


class Env:
    """A runtime wired to temp storage, a scripted model and fake actions."""

    def __init__(self, replies: list[dict], handlers: dict, approval_timeout: float = 30.0, speak=None):
        self.tmp = tempfile.TemporaryDirectory()
        self._old_home = os.environ.get("ULTRON_HOME")
        os.environ["ULTRON_HOME"] = self.tmp.name
        base = Path(self.tmp.name)
        self.outbox: list = []
        self.actions = FakeActions(handlers)
        self.model = ScriptedModel(replies)
        self.devices = DeviceRegistry(base / "devices.json")
        self.store = JobStore(base / "agent.db")
        self.workflows = WorkflowStore(base / "workflows", shipped=base / "shipped",
                                       known_tools=lambda: operator_tools.tool_names(self.actions),
                                       log=lambda *_: None)
        self.rt = Runtime(self.outbox.append, devices=self.devices, store=self.store, router=Router(self.model),
                          approval_timeout=approval_timeout, actions=self.actions, log=lambda *_: None,
                          speak=speak, workflows=self.workflows)
        self.rt._models_cache = (time.monotonic() + 1e9, {"cloud": False, "local": False, "copilot": False})
        offer = self.devices.create_offer("Test phone")
        self.phone = Phone(self.rt, offer, self.outbox)

    def close(self):
        self.rt.shutdown()
        if self._old_home is None:
            os.environ.pop("ULTRON_HOME", None)
        else:
            os.environ["ULTRON_HOME"] = self._old_home
        try:
            self.tmp.cleanup()
        except Exception:
            pass
