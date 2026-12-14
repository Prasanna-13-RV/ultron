"""ULTRON laptop dashboard: a local web UI served by the core on its loopback app (see docs/LAPTOP-UI.md)."""
from __future__ import annotations

import json
import os
import secrets
import shutil
import subprocess
import sys
import threading
import webbrowser
from pathlib import Path

from ultron_agent import paths
from ultron_agent.dashboard.routes import build_router

__all__ = ["attach"]

WINDOW_SIZE = "1280,800"


def _find_browser() -> str | None:
    """Edge first (always present on Windows 10/11), then Chrome."""
    roots = [os.environ.get(k) for k in ("ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA")]
    candidates = [Path(r) / sub for r in roots if r for sub in (
        r"Microsoft\Edge\Application\msedge.exe",)]
    candidates += [Path(r) / sub for r in roots if r for sub in (
        r"Google\Chrome\Application\chrome.exe",)]
    for path in candidates:
        if path.is_file():
            return str(path)
    for name in ("msedge", "chrome"):
        found = shutil.which(name)
        if found:
            return found
    return None


def _open_window(url: str, profile: Path) -> None:
    """Chromeless app window if a Chromium browser exists, otherwise the default browser. Never raises."""
    try:
        browser = _find_browser()
        if browser:
            flags = 0
            if sys.platform == "win32":
                flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
            subprocess.Popen(
                [browser, f"--app={url}", f"--window-size={WINDOW_SIZE}", f"--user-data-dir={profile}",
                 "--no-first-run", "--no-default-browser-check"],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                creationflags=flags, close_fds=True)
        else:
            webbrowser.open(url)
    except Exception:
        try:
            webbrowser.open(url)
        except Exception:
            pass


def attach(link, runtime) -> str:
    """Mount the dashboard under /dash on link.app and return its URL (the token is in the #fragment)."""
    token = secrets.token_urlsafe(32)
    link.app.include_router(build_router(runtime, link.port, token))
    base = f"http://127.0.0.1:{link.port}/dash/"
    home = paths.home()
    try:
        (home / "dashboard.json").write_text(json.dumps({"url": base, "port": link.port}), encoding="utf-8")
    except OSError:
        pass
    url = f"{base}#{token}"
    if os.environ.get("ULTRON_NO_WINDOW") != "1":
        threading.Thread(target=_open_window, args=(url, home / "dashboard-profile"),
                         name="ultron-dashboard-window", daemon=True).start()
    return url
