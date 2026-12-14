"""Where the agent keeps its state. Overridable with ULTRON_HOME (tests, portable installs)."""
from __future__ import annotations

import os
from pathlib import Path

AGENT_ROOT = Path(__file__).resolve().parent.parent


def home() -> Path:
    env = os.environ.get("ULTRON_HOME")
    if env:
        base = Path(env)
    else:
        base = Path(os.environ.get("LOCALAPPDATA") or Path.home() / ".local" / "share") / "Ultron"
    base.mkdir(parents=True, exist_ok=True)
    return base


def devices_file() -> Path:
    return home() / "devices.json"


def db_file() -> Path:
    return home() / "agent.db"


def link_file() -> Path:
    return home() / "link.json"


def tasks_dir() -> Path:
    return home() / "tasks"


def reports_dir() -> Path:
    return home() / "reports"


def config_file() -> Path:
    return home() / "agent.json"
