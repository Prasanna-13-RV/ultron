"""Which model answers.

    auto   Gemini first, then the provider configured in ULTRON (e.g. Ollama) — core.tasks.brain.ask.
    local  Never a cloud model. Only a configured provider that runs on this machine or on the
           user's own network (Ollama, LM Studio, llama.cpp…). If there is none, the task fails
           with a clear message instead of quietly using the cloud.

A scripted model (for tests and end-to-end runs without an API key) is used when
ULTRON_SCRIPTED_MODEL points at a JSON file: a list of {"text": str, "calls": [{"name", "args"}]}.
"""
from __future__ import annotations

import itertools
import json
import os
import threading

from core.tasks import brain
from core.tasks.brain import NoModel

AUTO, LOCAL = "auto", "local"


class ScriptedModel:
    """Replays canned model turns, one per call. Thread-safe."""

    def __init__(self, replies: list[dict]):
        self._replies = list(replies)
        self._lock = threading.Lock()
        self._ids = itertools.count(1)
        self.calls: list[dict] = []

    def __call__(self, system: str, turns: list, decls) -> dict:
        with self._lock:
            self.calls.append({"system": system, "turns": len(turns), "tools": [d["name"] for d in decls or []]})
            if not self._replies:
                raise NoModel("scripted model has no more replies", transient=False)
            reply = self._replies.pop(0)
            calls = [{"id": f"call_{next(self._ids)}", "name": c["name"], "args": c.get("args") or {}, "sig": ""}
                     for c in reply.get("calls") or []]
        return {"text": reply.get("text", ""), "calls": calls}


def scripted_from_env() -> ScriptedModel | None:
    path = os.environ.get("ULTRON_SCRIPTED_MODEL")
    if not path:
        return None
    with open(path, encoding="utf-8") as fh:
        return ScriptedModel(json.load(fh))


def local_provider_ids() -> list[str]:
    """Configured providers that are on the user's own hardware."""
    from core import gemini
    from memory.config_manager import get_provider_config
    from providers import llm_openai

    out = []
    for rung in gemini._provider_rungs(gemini.SMART):
        pid = rung[len(gemini.PROVIDER_PREFIX):]
        cfg = llm_openai.resolve_config(get_provider_config(pid) or {})
        url = str(cfg.get("base_url") or "")
        if url and llm_openai._is_own_hardware(url):
            out.append(rung)
    return out


def ask_local(system: str, turns: list, decls) -> dict:
    from core import gemini
    from core.action_loader import strip_meta

    rungs = local_provider_ids()
    if not rungs:
        raise NoModel("local-only mode needs a model on this computer, and none is configured "
                      "(set up Ollama under Settings > Engine & Providers)", transient=False)
    decls = strip_meta(decls) if decls else None
    errors = []
    for rung in rungs:
        try:
            return brain._ask_provider(rung, system, turns, decls)
        except Exception as e:
            errors.append(f"{rung}: {str(e)[:120]}")
    raise NoModel("the local model did not answer: " + "; ".join(errors[-2:]), transient=True)


class Router:
    def __init__(self, scripted: ScriptedModel | None = None):
        self._scripted = scripted if scripted is not None else scripted_from_env()

    @staticmethod
    def _engine(name: str, system: str, turns: list, decls) -> dict:
        if name == "gemini":
            return brain.ask(system, turns, decls, include_providers=False)
        from ultron_agent import copilot_brain
        return copilot_brain.ask(system, turns, decls)

    def ask(self, system: str, turns: list, decls, mode: str = AUTO) -> dict:
        if self._scripted is not None:
            return self._scripted(system, turns, decls)
        if mode == LOCAL:
            return ask_local(system, turns, decls)
        from ultron_agent import connections
        engines = connections.order()
        if not engines:
            raise NoModel("every AI engine is switched off or not connected: open Settings > Connections on the "
                          "laptop dashboard", transient=False)
        errors, transient = [], False
        for name in engines:
            try:
                reply = self._engine(name, system, turns, decls)
                connections.note_used(name)
                return reply
            except NoModel as e:
                errors.append(f"{connections.LABELS.get(name, name)}: {e}")
                transient = transient or e.transient
        raise NoModel(" | ".join(errors)[:600], transient=transient)
