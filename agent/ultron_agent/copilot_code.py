"""Code mode: hand a coding task to GitHub Copilot (the Copilot CLI that is signed in on this laptop).

Copilot works inside ONE folder. Two actions:
    ask   questions about the code. Shell and file writes are denied.
    edit  changes files. File writes are allowed, shell commands are not (a --deny-tool rule always beats
          an allow rule), so it can edit the project but cannot run programs, install packages or push.
After an edit the exact list of added / changed / removed files is returned, so the phone shows what happened.

Only used for jobs in `auto` mode: the code goes to GitHub's cloud, so `local` jobs are refused.
"""
from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

from core import outcome
from ultron_agent import copilot_cli

TIMEOUT = 600
MAX_FILES = 5000
SKIP = {".git", "node_modules", ".venv", "venv", "__pycache__", "dist", "build", ".next"}
_ALWAYS_DENY = ("shell", "write(.env)", "write(**/.env)", "write(**/.git/**)", "write(**/*.pem)", "write(**/*.key)")


def find_cli() -> str | None:
    return shutil.which("copilot")


def check_workspace(path: str) -> Path:
    p = Path(str(path or "")).expanduser()
    if not str(path or "").strip() or not p.is_absolute():
        raise ValueError("workspace must be a full path, e.g. C:\\Users\\me\\projects\\app")
    p = p.resolve()
    if not p.is_dir():
        raise ValueError(f"workspace does not exist: {p}")
    if p == Path(p.anchor) or p == Path.home().resolve() or p == Path(os.environ.get("SystemRoot", "C:\\Windows")).resolve():
        raise ValueError("pick a specific project folder, not a drive root or your whole profile")
    return p


def snapshot(root: Path) -> dict[str, tuple[int, int]]:
    out: dict[str, tuple[int, int]] = {}
    for dirpath, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d not in SKIP]
        for name in files:
            full = Path(dirpath) / name
            try:
                st = full.stat()
            except OSError:
                continue
            out[str(full.relative_to(root))] = (st.st_size, st.st_mtime_ns)
            if len(out) > MAX_FILES:
                return out
    return out


def diff(before: dict, after: dict) -> tuple[list[str], list[str], list[str]]:
    added = sorted(set(after) - set(before))
    removed = sorted(set(before) - set(after))
    changed = sorted(k for k in set(before) & set(after) if before[k] != after[k])
    return added, changed, removed


def policy_args(action: str, model: str = "", workspace: str = "") -> list[str]:
    args: list[str] = []
    if model:
        args += ["--model", model]
    if action == "edit":
        # Writes are allowed ONLY under the workspace; anything else is refused because nobody can be asked.
        scope = workspace.replace("\\", "/").rstrip("/")
        args.append(f"--allow-tool=write({scope}/**)")
    else:
        args.append("--deny-tool=write")
    for rule in _ALWAYS_DENY:
        args.append(f"--deny-tool={rule}")
    return args


def build_args(cli: str, action: str, prompt: str, model: str = "", workspace: str = "") -> list[str]:
    return [cli, "-p", prompt, "--no-ask-user", "--silent", *policy_args(action, model, workspace)]


def run(action: str, workspace: str, prompt: str, model: str = "", runner=subprocess.run) -> str:
    name = "copilot_code"
    if action not in ("ask", "edit"):
        return outcome.failed(name, "action must be 'ask' or 'edit'")
    prompt = (prompt or "").strip()
    if not prompt:
        return outcome.failed(name, "prompt is empty")
    cli = find_cli()
    if not cli:
        return outcome.failed(name, "the Copilot CLI is not installed or not on PATH")
    try:
        ws = check_workspace(workspace)
    except ValueError as e:
        return outcome.failed(name, str(e))
    before = snapshot(ws) if action == "edit" else {}
    try:
        proc = copilot_cli.invoke(prompt, policy_args(action, model, str(ws)), cwd=str(ws), timeout=TIMEOUT,
                                  runner=runner, cli=cli)
    except subprocess.TimeoutExpired:
        extra = ""
        if action == "edit":
            a, c, r = diff(before, snapshot(ws))
            extra = f" Files touched so far: added {a}, changed {c}, removed {r}."
        return outcome.unverified(name, f"Copilot was still working after {TIMEOUT // 60} minutes and was stopped." + extra)
    except OSError as e:
        return outcome.failed(name, f"could not start Copilot: {e}")
    text = (proc.stdout or "").strip()
    if proc.returncode != 0:
        return outcome.failed(name, f"Copilot exited with code {proc.returncode}: {(proc.stderr or text)[-400:].strip()}")
    if action == "ask":
        return outcome.done(name, action="ask", workspace=str(ws), answer=text[:6000] or "(no answer)")
    added, changed, removed = diff(before, snapshot(ws))
    summary = f"added {len(added)}, changed {len(changed)}, removed {len(removed)} file(s)"
    return outcome.done(name, action="edit", workspace=str(ws), summary=summary, added=added[:50],
                        changed=changed[:50], removed=removed[:50], copilot_said=text[:3000])


DECLARATION = {
    "name": "copilot_code",
    "description": (
        "Delegate a coding task to GitHub Copilot inside ONE project folder. action 'ask' answers questions about "
        "the code (read-only). action 'edit' lets Copilot create and change files there (it cannot run commands). "
        "The result lists exactly which files were added, changed or removed. Both ask the user for approval first. "
        "Use it for code questions, bug fixes and small features; never for anything outside a project folder."),
    "parameters": {"type": "OBJECT", "properties": {
        "action": {"type": "STRING", "description": "ask | edit"},
        "workspace": {"type": "STRING", "description": "Full path of the project folder Copilot works in"},
        "prompt": {"type": "STRING", "description": "What Copilot should answer or change, in plain words"},
    }, "required": ["action", "workspace", "prompt"]},
}
