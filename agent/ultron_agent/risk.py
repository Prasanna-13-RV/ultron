"""What needs the user's approval before it runs.

Three levels:
    read    changes nothing on the computer or in the world — runs without asking.
    write   changes something (files, settings, windows, reminders) — asks on the phone.
    danger  hard to undo or acts as the user (delete, send, run code, type/click anywhere,
            power) — asks on the phone, shown in red.

The table is a WHITELIST of read-only actions. A tool or action that is not listed is `write`,
so a new action added later asks for approval until someone decides it is safe.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass

READ, WRITE, DANGER = "read", "write", "danger"

# tool -> actions that only read. "*" = every action of that tool reads.
_READ = {
    "web_search": {"*"},
    "weather_report": {"*"},
    "flight_finder": {"*"},
    "youtube_video": {"summarize", "get_info", "trending"},
    "file_controller": {"list", "read", "find", "largest", "disk_usage", "info"},
    "file_processor": {"describe", "ocr", "summarize", "extract_text", "info", "word_count", "analyze",
                       "stats", "validate", "list", "explain", "review", "transcribe"},
    "browser_control": {"get_text", "get_url", "list_browsers"},
    "desktop_control": {"current_wallpaper", "list", "stats"},
    "game_updater": {"list", "download_status", "schedule_status"},
    "code_helper": {"explain"},
}

# tool/action pairs that are DANGER rather than merely WRITE.
_DANGER = {
    "file_controller": {"delete", "write"},
    "send_message": {"*"},
    "computer_control": {"*"},
    "computer_settings": {"restart", "shutdown", "toggle_wifi", "lock_screen", "lock", "wifi_on",
                          "wifi_off", "sleep", "hibernate", "close_window"},
    "code_helper": {"run"},
    "file_processor": {"run", "test"},
    "dev_agent": {"*"},
    "copilot_code": {"edit"},
}

def register(tool: str, read: tuple = (), danger: tuple = (), all_read: bool = False, all_danger: bool = False) -> None:
    """Lets a tool module declare its own risk levels (anything not declared stays `write`).
    read   = actions that only look; danger = actions that are hard to undo or act as the user."""
    if all_read or read:
        _READ[tool] = {"*"} if all_read else set(read)
    if all_danger or danger:
        _DANGER[tool] = {"*"} if all_danger else set(danger)


_SECRET = re.compile(r"(pass(word)?|token|secret|api[_-]?key|credential|pin)\b", re.I)


@dataclass(frozen=True)
class Risk:
    level: str
    summary: str
    details: str


def _action(args: dict) -> str:
    return str(args.get("action") or args.get("mode") or "").strip().lower()


def action_of(args: dict) -> str:
    return _action(args or {})


def level_for(tool: str, args: dict) -> str:
    action = _action(args or {})
    danger = _DANGER.get(tool, set())
    if "*" in danger or (action and action in danger):
        return DANGER
    if tool == "game_updater" and (args or {}).get("shutdown_when_done"):
        return DANGER
    if tool == "flight_finder" and (args or {}).get("save"):
        return WRITE
    read = _READ.get(tool)
    if read and ("*" in read or (action and action in read)):
        return READ
    return WRITE


def _short(value, limit: int = 300) -> str:
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, default=str)
    text = " ".join(text.split())
    return text if len(text) <= limit else text[:limit - 1] + "…"


def describe(tool: str, args: dict) -> tuple[str, str]:
    """(one-line summary, pretty details) with secrets masked and long values trimmed."""
    args = dict(args or {})
    action = _action(args)
    target = next((str(args[k]) for k in ("path", "file_path", "url", "app_name", "receiver", "query",
                                          "name", "text", "message_text", "description", "city")
                   if args.get(k)), "")
    summary = f"{tool}{' · ' + action if action else ''}" + (f" → {_short(target, 120)}" if target else "")
    shown = {k: ("•••" if _SECRET.search(k) else _short(v)) for k, v in args.items() if v not in (None, "")}
    details = "\n".join(f"{k}: {v}" for k, v in shown.items())
    return summary, details


def classify(tool: str, args: dict) -> Risk:
    summary, details = describe(tool, args)
    return Risk(level_for(tool, args or {}), summary, details)
