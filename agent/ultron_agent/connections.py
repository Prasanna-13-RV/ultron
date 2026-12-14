"""Which AI engines are connected, how to test them, and which one a phone task uses.

Engines
    gemini    Google Gemini (key in agent\\config\\api_keys.json).
    copilot   GitHub Copilot CLI signed in on this laptop (copilot_brain.py).
Settings live in `<ULTRON_HOME>\\agent.json` under "connections".
`order()` is the list the router tries: the preferred engine first, then (when fallback is on) the other enabled ones.
Jobs in `local` mode never use either: they only use a model on this computer (router.ask_local).
"""
from __future__ import annotations

import json
import os
import subprocess
import threading
import time

from ultron_agent import copilot_cli, paths

ENGINES = ("gemini", "copilot")
LABELS = {"gemini": "Google Gemini", "copilot": "GitHub Copilot"}
_lock = threading.RLock()
_tests: dict[str, dict] = {}
_last_used: dict[str, float] = {}


# ── settings ────────────────────────────────────────────────────────────────
def _read_all() -> dict:
    try:
        data = json.loads(paths.config_file().read_text(encoding="utf-8-sig"))
        if not isinstance(data, dict):
            raise ValueError("agent configuration must be a JSON object")
        return data
    except FileNotFoundError:
        return {}


def settings() -> dict:
    raw = _read_all().get("connections")
    raw = raw if isinstance(raw, dict) else {}
    enabled = raw.get("enabled") if isinstance(raw.get("enabled"), dict) else {}
    preferred = raw.get("preferred") if raw.get("preferred") in ("auto", *ENGINES) else "auto"
    return {"preferred": preferred, "fallback": raw.get("fallback") is not False,
            "enabled": {"gemini": enabled.get("gemini") is not False,
                        "copilot": enabled.get("copilot") is True}}


def _save(conn: dict) -> None:
    with _lock:
        data = _read_all()
        data["connections"] = conn
        tmp = paths.config_file().with_suffix(".tmp")
        tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
        os.replace(tmp, paths.config_file())


def update(preferred: str | None = None, enabled: dict | None = None, fallback: bool | None = None) -> dict:
    with _lock:
        cur = settings()
        if preferred is not None:
            if preferred not in ("auto", *ENGINES):
                raise ValueError("preferred must be auto, gemini or copilot")
            cur["preferred"] = preferred
        for k, v in (enabled or {}).items():
            if k not in ENGINES:
                raise ValueError(f"unknown engine {k!r}")
            if not isinstance(v, bool):
                raise ValueError(f"{k} enabled must be true or false")
            cur["enabled"][k] = v
        if fallback is not None:
            if not isinstance(fallback, bool):
                raise ValueError("fallback must be true or false")
            cur["fallback"] = fallback
        _save(cur)
        return cur


def order(cfg: dict | None = None) -> list[str]:
    """Engines to try, best first. Empty when everything is switched off."""
    cfg = cfg or settings()
    on = [e for e in ENGINES if cfg["enabled"].get(e)]
    pref = cfg["preferred"]
    if pref in on:
        rest = [e for e in on if e != pref] if cfg["fallback"] else []
        return [pref, *rest]
    if pref != "auto" and not cfg["fallback"]:
        return []
    return on


def note_used(engine: str) -> None:
    _last_used[engine] = time.time()


# ── gemini ──────────────────────────────────────────────────────────────────
def gemini_key_present() -> bool:
    from core import gemini
    return bool(gemini.api_key(refresh=True))


def set_gemini_key(key: str) -> dict:
    key = (key or "").strip()
    if len(key) < 20 or any(c.isspace() for c in key):
        raise ValueError("that does not look like a Gemini API key (create one at aistudio.google.com/apikey)")
    from memory.config_manager import save_api_keys
    save_api_keys(key)
    from core import gemini
    gemini.api_key(refresh=True)
    _tests.pop("gemini", None)
    return {"saved": True, "masked": key[:4] + "…" + key[-3:]}


def remove_gemini_key() -> None:
    from memory.config_manager import save_api_keys
    save_api_keys("")
    from core import gemini
    gemini.api_key(refresh=True)
    _tests.pop("gemini", None)


def test_gemini() -> dict:
    from core import gemini

    t0 = time.time()
    if not gemini.api_key(refresh=True):
        return _result("gemini", False, "no_key", "No Gemini API key is saved yet.", t0)
    ladder = [m for m in gemini._LADDERS[gemini.FAST] if m != gemini.LIVE and not m.startswith(gemini.PROVIDER_PREFIX)]
    busy = False
    for model in ladder[:4]:
        try:
            client = gemini.client(timeout_ms=25_000)
            resp = client.models.generate_content(model=model, contents="Reply with the single word: OK")
            if (getattr(resp, "text", "") or "").strip():
                return _result("gemini", True, "connected", f"Answered using {model}.", t0)
        except Exception as e:
            msg = str(e)
            if gemini.is_key_error(msg):
                return _result("gemini", False, "key_invalid", "Google rejected this API key. Paste a new one.", t0)
            if gemini.is_quota_error(msg) or gemini.is_unavailable_error(msg):
                busy = True
                continue
            if any(w in msg.lower() for w in ("getaddrinfo", "connect", "timed out", "certificate", "ssl")):
                return _result("gemini", False, "offline", "Cannot reach Google from this network.", t0)
    if busy:
        return _result("gemini", False, "busy", "Gemini is overloaded or out of quota right now; "
                                                 "a successful connection has not been confirmed.", t0)
    return _result("gemini", False, "error", "No Gemini model answered.", t0)


# ── copilot ─────────────────────────────────────────────────────────────────
def test_copilot(runner=subprocess.run) -> dict:
    t0 = time.time()
    cli = copilot_cli.find_cli()
    if not cli:
        return _result("copilot", False, "not_installed", "The Copilot CLI is not installed. Install it with "
                                                         "`npm install -g @github/copilot`, then sign in by running `copilot`.", t0)
    try:
        proc = runner([cli, "--no-ask-user", "--silent", "--disable-builtin-mcps", "--available-tools=",
                       "--no-custom-instructions", "--no-auto-update"],
                      input="Reply with exactly the single word: PONG.", timeout=90,
                      capture_output=True, text=True, encoding="utf-8", errors="replace")
    except subprocess.TimeoutExpired:
        return _result("copilot", False, "error", "Copilot did not answer within 90 seconds.", t0)
    except OSError:
        return _result("copilot", False, "error", "Could not start Copilot.", t0)
    out = (proc.stdout or "").strip()
    if proc.returncode == 0 and "PONG" in out.upper():
        return _result("copilot", True, "connected", "Copilot answered.", t0)
    err = (proc.stderr or out or f"exit code {proc.returncode}").strip()
    if any(w in err.lower() for w in ("login", "authenticate", "unauthorized", "not signed", "401")):
        return _result("copilot", False, "not_signed_in", "Copilot is installed but not signed in. Run `copilot` once in a "
                                                          "terminal and sign in with your GitHub account.", t0)
    return _result("copilot", False, "error", "Copilot did not answer the connection test.", t0)


# ── common ──────────────────────────────────────────────────────────────────
def _result(engine: str, ok: bool, state: str, detail: str, t0: float) -> dict:
    res = {"id": engine, "ok": ok, "state": state, "detail": detail, "ms": int((time.time() - t0) * 1000),
           "tested_at": int(time.time() * 1000)}
    _tests[engine] = res
    return res


def test(engine: str) -> dict:
    if engine == "gemini":
        return test_gemini()
    if engine == "copilot":
        return test_copilot()
    raise ValueError(f"unknown engine {engine!r}")


def status() -> dict:
    """Cheap (no network): what is configured, the last test result for each, and the order that would be used."""
    cfg = settings()
    engines = []
    for e in ENGINES:
        if e == "gemini":
            configured, hint = gemini_key_present(), "Add your Gemini API key."
        else:
            configured, hint = bool(copilot_cli.find_cli()), "Install the Copilot CLI and sign in."
        t = _tests.get(e)
        engines.append({"id": e, "label": LABELS[e], "enabled": cfg["enabled"][e], "configured": configured,
                        "hint": "" if configured else hint, "last_test": t,
                        "connected": bool(t and t["ok"]) if t else None,
                        "last_used": int(_last_used.get(e, 0) * 1000) or None})
    return {"preferred": cfg["preferred"], "fallback": cfg["fallback"], "engines": engines, "order": order(cfg),
            "local_only_note": "Jobs set to 'Local only' never use Gemini or Copilot."}


def summary_for_phone() -> list[dict]:
    """Small, safe subset for the phone's Settings screen (no keys, no paths)."""
    return [{"id": e["id"], "label": e["label"], "enabled": e["enabled"], "configured": e["configured"],
             "connected": e["connected"], "detail": (e["last_test"] or {}).get("detail", "")[:120]}
            for e in status()["engines"]]
