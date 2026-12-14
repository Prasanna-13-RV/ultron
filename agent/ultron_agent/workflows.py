"""Workflows: saved, parameterised instructions the operator can run with one tap.

A workflow is a JSON file (`<ULTRON_HOME>/workflows/<id>.json`; samples ship in `agent/workflows/`
and are read-only; a user file with the same id overrides the shipped one). It holds a prompt with
`{{param}}` placeholders, the tools the model may use, and the `grants` the user approves once at
start (see UPGRADE-CONTRACT §2).

Rendering is plain text substitution, in one pass: a value is never evaluated, never re-expanded,
loses control characters and is capped at 500 characters.
"""
from __future__ import annotations

import json
import math
import os
import re
import threading
import unicodedata
from pathlib import Path, PureWindowsPath
from typing import Callable

from ultron_agent import paths

ID_RE = re.compile(r"^[a-z0-9-]{3,40}$")
KEY_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,39}$")
PLACEHOLDER = re.compile(r"\{\{\s*([A-Za-z0-9_]+)\s*\}\}")
ICONS = ("table", "globe", "mail", "file", "chart", "tool", "clock")
PARAM_TYPES = ("text", "folder", "number", "choice")
RISKS = ("write", "danger")
MODES = ("auto", "local")
MAX_VALUE = 500
MAX_PROMPT = 6000
MAX_FILE = 64 * 1024


class WorkflowError(ValueError):
    """The definition or the parameters are not acceptable; the message is meant for the user."""

    def __init__(self, message: str, errors: list[str] | None = None):
        super().__init__(message)
        self.errors = errors or [message]


def _clean(text) -> str:
    """Control characters (newlines included) become spaces, so a value cannot add its own lines."""
    return "".join(" " if unicodedata.category(c) in ("Cc", "Cf", "Zl", "Zp") else c for c in str(text)).strip()


def _is_abs(path: str) -> bool:
    win = PureWindowsPath(path)                       # a drive (or \\server\share) AND a root: "C:\x", never "\x" or "x"
    return bool(win.drive and win.root)


def _has_dotdot(path: str) -> bool:
    return ".." in re.split(r"[\\/]", path)


class WorkflowStore:
    def __init__(self, directory: Path | None = None, shipped: Path | None = None,
                 known_tools: Callable[[], set] | None = None, log=print):
        self._dir = Path(directory) if directory else None
        self._shipped = Path(shipped) if shipped else paths.shipped_workflows_dir()
        self._known = known_tools
        self._log = log
        self._lock = threading.RLock()

    @property
    def directory(self) -> Path:
        d = self._dir or paths.workflows_dir()
        d.mkdir(parents=True, exist_ok=True)
        return d

    # ── reading ──────────────────────────────────────────────────────────────
    def _read(self, path: Path, builtin: bool) -> dict | None:
        try:
            if path.stat().st_size > MAX_FILE:
                raise ValueError("file is too large")
            data = json.loads(path.read_text(encoding="utf-8"))
            if (not isinstance(data, dict) or not ID_RE.match(str(data.get("id") or ""))
                    or data["id"] != path.stem or not data.get("prompt") or not data.get("name")):
                raise ValueError("not a workflow definition")
        except (OSError, ValueError) as e:
            self._log(f"[workflows] skipped {path.name}: {e}")
            return None
        out = self._normalise(data)
        out["builtin"] = builtin
        return out

    def _all(self) -> dict[str, dict]:
        found: dict[str, dict] = {}
        for folder, builtin in ((self._shipped, True), (self.directory, False)):
            try:
                files = sorted(Path(folder).glob("*.json"))
            except OSError:
                files = []
            for f in files:
                wf = self._read(f, builtin)
                if wf:
                    found[wf["id"]] = wf              # the user's file, read last, overrides the shipped one
        return found

    def list(self) -> list[dict]:
        with self._lock:
            return sorted(self._all().values(), key=lambda w: (w["name"].lower(), w["id"]))

    def get(self, workflow_id: str) -> dict | None:
        if not isinstance(workflow_id, str) or not ID_RE.match(workflow_id):
            return None
        with self._lock:
            return self._all().get(workflow_id)

    # ── writing ──────────────────────────────────────────────────────────────
    def save(self, definition: dict) -> dict:
        wf = self.check(definition)
        with self._lock:
            target = self.directory / f"{wf['id']}.json"
            tmp = target.with_suffix(".tmp")
            tmp.write_text(json.dumps(wf, indent=2, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, target)
        wf["builtin"] = False
        return wf

    def delete(self, workflow_id: str) -> bool:
        """Removes the user's file (which reverts a customised built-in to its shipped version)."""
        if not isinstance(workflow_id, str) or not ID_RE.match(workflow_id):
            return False
        with self._lock:
            target = self.directory / f"{workflow_id}.json"
            if not target.exists():
                if (self._shipped / f"{workflow_id}.json").exists():
                    raise WorkflowError("this is a built-in workflow and cannot be deleted")
                return False
            target.unlink()
            return True

    # ── validation ───────────────────────────────────────────────────────────
    def _known_tools(self) -> set | None:
        if self._known is None:
            return None
        try:
            return set(self._known())
        except Exception as e:
            self._log(f"[workflows] could not list tools: {e}")
            return None

    def validate(self, definition) -> list[str]:
        """Every problem with the definition, as plain sentences. An empty list means it is valid."""
        errors: list[str] = []
        if not isinstance(definition, dict):
            return ["the workflow must be an object"]
        d = definition
        if not ID_RE.match(str(d.get("id") or "")):
            errors.append("id must be 3-40 characters: lower-case letters, digits and dashes")
        name = d.get("name")
        if not isinstance(name, str) or not name.strip() or len(name) > 80:
            errors.append("name is required (up to 80 characters)")
        if not isinstance(d.get("description", ""), str) or len(d.get("description") or "") > 500:
            errors.append("description must be text of up to 500 characters")
        if d.get("icon") not in (None, *ICONS):
            errors.append("icon must be one of: " + ", ".join(ICONS))
        if d.get("mode") not in (None, *MODES):
            errors.append("mode must be auto or local")

        declared: dict[str, dict] = {}
        params = d.get("params", [])
        if not isinstance(params, list) or len(params) > 20:
            errors.append("params must be a list of at most 20 parameters")
            params = []
        for i, p in enumerate(params, 1):
            if not isinstance(p, dict):
                errors.append(f"parameter {i} must be an object")
                continue
            key = p.get("key")
            if not isinstance(key, str) or not KEY_RE.match(key):
                errors.append(f"parameter {i}: key must be letters, digits or _ (starting with a letter)")
                continue
            if key in declared:
                errors.append(f"parameter {key!r} is declared twice")
            declared[key] = p
            if p.get("type", "text") not in PARAM_TYPES:
                errors.append(f"parameter {key!r}: type must be one of {', '.join(PARAM_TYPES)}")
            for field_ in ("label", "default"):
                value = p.get(field_, "")
                if not isinstance(value, (str, int, float)) or len(str(value)) > MAX_VALUE:
                    errors.append(f"parameter {key!r}: {field_} must be short text")
            choices = p.get("choices", [])
            if p.get("type") == "choice" and (
                    not isinstance(choices, list) or not choices or len(choices) > 50
                    or not all(isinstance(c, str) and 0 < len(c) <= 100 for c in choices)):
                errors.append(f"parameter {key!r}: a choice needs a list of 1-50 short options")
            if p.get("type") == "folder" and p.get("default"):
                default = str(p["default"])
                if not _is_abs(default) or _has_dotdot(default):
                    errors.append(f"parameter {key!r}: the default folder must be a full path without '..'")

        prompt = d.get("prompt")
        if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > MAX_PROMPT:
            errors.append(f"prompt is required (up to {MAX_PROMPT} characters)")
        else:
            for ph in sorted(set(PLACEHOLDER.findall(prompt))):
                if ph not in declared:
                    errors.append("the prompt uses {{" + ph + "}} but no parameter has that key")
            if re.search(r"\{\{(?!\s*[A-Za-z0-9_]+\s*\}\})", prompt):
                errors.append("the prompt has a malformed {{placeholder}}")

        known = self._known_tools()
        tools = d.get("tools", [])
        if not isinstance(tools, list) or len(tools) > 60 or not all(isinstance(t, str) for t in tools):
            errors.append("tools must be a list of tool names")
            tools = []
        for t in tools:
            if known is not None and t not in known:
                errors.append(f"unknown tool {t!r}")
        grants = d.get("grants", [])
        if not isinstance(grants, list) or len(grants) > 30:
            errors.append("grants must be a list of at most 30 items")
            grants = []
        for i, g in enumerate(grants, 1):
            if not isinstance(g, dict) or not isinstance(g.get("tool"), str):
                errors.append(f"grant {i} must name a tool")
                continue
            if known is not None and g["tool"] not in known:
                errors.append(f"grant {i}: unknown tool {g['tool']!r}")
            if g.get("risk") not in RISKS:
                errors.append(f"grant {i} ({g['tool']}): risk must be write or danger")
            acts = g.get("actions")
            if acts is not None and (not isinstance(acts, list) or not all(isinstance(a, str) for a in acts)):
                errors.append(f"grant {i} ({g['tool']}): actions must be a list of names")
            if not isinstance(g.get("why", ""), str) or len(g.get("why") or "") > 300:
                errors.append(f"grant {i} ({g['tool']}): why must be short text")

        sched = d.get("schedule")
        if sched is not None:
            ok = isinstance(sched, dict) and (
                (set(sched) == {"daily"} and re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d", str(sched["daily"])))
                or (set(sched) == {"every_minutes"} and isinstance(sched["every_minutes"], int)
                    and not isinstance(sched["every_minutes"], bool) and 1 <= sched["every_minutes"] <= 10080))
            if not ok:
                errors.append('schedule must be null, {"daily": "HH:MM"} or {"every_minutes": n}')
        return errors

    @staticmethod
    def _normalise(d: dict) -> dict:
        params = []
        for p in d.get("params") or []:
            if isinstance(p, dict):
                choices = p.get("choices")
                params.append({"key": str(p.get("key", "")), "label": str(p.get("label") or p.get("key", "")),
                               "type": p.get("type") if p.get("type") in PARAM_TYPES else "text",
                               "required": bool(p.get("required", False)), "default": str(p.get("default") or ""),
                               "choices": [str(c) for c in choices] if isinstance(choices, list) else []})
        grants = []
        for g in d.get("grants") or []:
            if isinstance(g, dict) and g.get("tool"):
                item = {"tool": str(g["tool"]), "risk": "danger" if g.get("risk") == "danger" else "write"}
                if isinstance(g.get("actions"), list) and g["actions"]:
                    item["actions"] = [str(a) for a in g["actions"]]
                if g.get("why"):
                    item["why"] = str(g["why"])
                grants.append(item)
        return {"id": str(d.get("id", "")), "name": str(d.get("name", "")).strip(),
                "description": str(d.get("description") or ""),
                "icon": d.get("icon") if d.get("icon") in ICONS else "tool",
                "params": params, "prompt": str(d.get("prompt", "")),
                "tools": [str(t) for t in d.get("tools") or []] if isinstance(d.get("tools"), list) else [],
                "grants": grants, "mode": "local" if d.get("mode") == "local" else "auto",
                "schedule": d.get("schedule") if isinstance(d.get("schedule"), dict) else None}

    def check(self, definition) -> dict:
        """The normalised definition, or WorkflowError listing every problem."""
        errors = self.validate(definition)
        if errors:
            raise WorkflowError("; ".join(errors), errors)
        return self._normalise(definition)

    # ── rendering ────────────────────────────────────────────────────────────
    def render(self, definition: dict, params: dict | None = None) -> str:
        wf = self.check(definition)
        given = params if isinstance(params, dict) else {}
        values: dict[str, str] = {}
        for p in wf["params"]:
            raw = given.get(p["key"])
            if raw is None or (isinstance(raw, str) and not raw.strip()):
                raw = p["default"]
            if isinstance(raw, bool) or not isinstance(raw, (str, int, float)):
                raise WorkflowError(f"{p['label']}: a plain value is needed")
            text = _clean(raw)
            if not text:
                if p["required"]:
                    raise WorkflowError(f"{p['label']} is required")
                values[p["key"]] = ""
                continue
            values[p["key"]] = self._typed(p, text[:MAX_VALUE].rstrip())
        return PLACEHOLDER.sub(lambda m: values.get(m.group(1), ""), wf["prompt"])

    @staticmethod
    def _typed(p: dict, text: str) -> str:
        kind, label = p["type"], p["label"]
        if kind == "number":
            try:
                number = float(text)
            except ValueError:
                raise WorkflowError(f"{label} must be a number") from None
            if not math.isfinite(number):
                raise WorkflowError(f"{label} must be a number")
            return str(int(number)) if number == int(number) and "e" not in text.lower() else text
        if kind == "choice" and text not in p["choices"]:
            raise WorkflowError(f"{label} must be one of: {', '.join(p['choices'])}")
        if kind == "folder" and (not _is_abs(text) or _has_dotdot(text)):
            raise WorkflowError(f"{label} must be a full folder path (like C:\\Users\\me\\Documents) without '..'")
        return text
