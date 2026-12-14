"""ULTRON's laptop voice: approval requests and short job results, spoken aloud.

`Speaker.say()` never blocks and never raises. One worker thread owns a bounded queue and an
engine chain (first engine whose silent startup probe passes wins):

    1. ultron  - the repo's own ULTRON voice (edge-tts Christopher + DSP), played through sounddevice.
                 Uses `providers.tts_ultron_reference` when importable, else an equivalent
                 edge-tts + pedalboard chain driven by `config/ultron_voice.json`.
    2. sapi    - Windows System.Speech via a short PowerShell child, pitch/rate lowered.
    3. silent  - logs once and drops the line.

An engine that fails (no network, no audio device, missing package, COM error) is benched for five
minutes and the next one takes over; the benched engine is re-probed afterwards.

Manual use:  python -m ultron_agent.voice say "text" [--engine ultron|sapi] | status | --self-test [--play]
"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import re
import subprocess
import sys
import threading
import time
from collections import deque
from datetime import datetime
from pathlib import Path
from xml.sax.saxutils import escape as _xml_escape

log = logging.getLogger("ultron.voice")

AGENT_DIR = Path(__file__).resolve().parent.parent
RETRY_SECONDS = 300.0
DUPLICATE_SECONDS = 10.0
MAX_WAITING_NORMAL = 3
MAX_WAITING_URGENT = 8
MAX_CHARS = 220
ENGINE_CHOICES = ("auto", "ultron", "sapi")
PROBE_LINE = "Online."
SELF_TEST_LINE = "ULTRON online. Approval needed."

# --------------------------------------------------------------------------- text hygiene

_FENCE = re.compile(r"```.*?(?:```|$)", re.S)
_IMAGE = re.compile(r"!\[([^\]]*)\]\([^)]*\)")
_LINK = re.compile(r"\[([^\]]+)\]\([^)]*\)")
_URL = re.compile(r"(?:\b[a-z][a-z0-9+.\-]*://|\bwww\.)[^\s<>\"')\]]+", re.I)
_WIN_PATH = re.compile(r"(?:\b[A-Za-z]:[\\/]|\\\\[\w.$-]+\\)[^\s\"'<>|*?]*")
_REL_WIN_PATH = re.compile(r"(?<![\w\\])[\w.\-]+(?:\\[\w.\-]+)+\\?")
_UNIX_PATH = re.compile(r"(?<![\w:/.\-])(?:~|\.{1,2})?(?:/[\w.@%+\-]+){2,}/?")
_SECRET_KV = re.compile(
    r"\b(?:api[_-]?key|apikey|access[_-]?key|client[_-]?secret|secret|password|passwd|pwd|token|"
    r"auth(?:orization)?|bearer)\b\s*[:=]?\s*(?:bearer\s+)?[^\s,;]+", re.I)
_SECRET_PREFIX = re.compile(
    r"\b(?:sk|pk|rk|ghp|gho|ghs|ghu|github_pat|xox[abprs]|AKIA|ASIA|AIza)[-_A-Za-z0-9]{12,}")
_JWT = re.compile(r"\beyJ[\w\-]{5,}\.[\w\-]{5,}\.[\w\-]*")
_LONG_TOKEN = re.compile(r"[A-Za-z0-9+/_=\-]{20,}")
_HTML = re.compile(r"<[^>\n]{1,200}>")
_EMOJI = re.compile("[\U0001F000-\U0001FFFF\u2600-\u27BF\u2B00-\u2BFF\uFE0F\u200d]")
_LINE_MARKUP = re.compile(r"^\s*(?:#{1,6}\s+|>+\s*|[-*+]\s+|\d+[.)]\s+)", re.M)


def _looks_secret(token: str) -> bool:
    has_digit = any(c.isdigit() for c in token)
    has_alpha = any(c.isalpha() for c in token)
    if re.fullmatch(r"[0-9a-fA-F]{32,}", token):
        return True
    if len(token) >= 20 and has_digit and has_alpha:
        return True
    return len(token) >= 40 and "-" not in token and " " not in token


def _redact_tokens(text: str) -> str:
    return _LONG_TOKEN.sub(lambda m: "a secret" if _looks_secret(m.group(0)) else m.group(0), text)


def _cap(text: str, limit: int) -> str:
    if len(text) <= limit:
        return text
    cut = text[:limit]
    end = max(cut.rfind(c) for c in ".!?")
    if end >= 40:
        return cut[:end + 1]
    space = cut.rfind(" ")
    cut = cut[:space] if space >= 40 else cut
    return cut.rstrip(" ,;:-") + "."


def clean_text(text, limit: int = MAX_CHARS) -> str:
    """Make `text` safe and pleasant to speak: no markdown, links, paths or secrets; capped."""
    if not isinstance(text, str):
        text = "" if text is None else str(text)
    s = _FENCE.sub(" a code block. ", text)
    s = _IMAGE.sub(r"\1", s)
    s = _LINK.sub(r"\1", s)
    s = _JWT.sub("a secret", s)
    s = _SECRET_KV.sub("a secret", s)
    s = _URL.sub("a link", s)
    s = _WIN_PATH.sub("a file", s)
    s = _UNIX_PATH.sub("a file", s)
    s = _REL_WIN_PATH.sub("a file", s)
    s = _SECRET_PREFIX.sub("a secret", s)
    s = _redact_tokens(s)
    s = _HTML.sub(" ", s)
    s = _LINE_MARKUP.sub("", s)
    s = re.sub(r"`+", "", s)
    s = re.sub(r"(\*\*|__|~~)", "", s)
    s = re.sub(r"(?<!\w)\*+|\*+(?!\w)", "", s)
    s = s.replace("|", ", ").replace("_", " ")
    s = _EMOJI.sub("", s)
    s = re.sub(r"(?<=[^\s.!?:;,])[ \t]*\r?\n+[ \t]*", ". ", s)
    s = re.sub(r"\s+", " ", s).strip(" \t.,;:-")
    s = re.sub(r"(\ba (?:secret|link|file)\b)(?:[ ,.]+\1\b)+", r"\1", s)
    return _cap(s, limit).strip()


# --------------------------------------------------------------------------- configuration

def _default_config() -> dict:
    return {"enabled": True, "engine": "auto", "rate": 1.0, "volume": 0.9, "quiet_hours": None}


def _parse_hhmm(value) -> int | None:
    m = re.fullmatch(r"\s*(\d{1,2}):(\d{2})\s*", value) if isinstance(value, str) else None
    if not m:
        return None
    h, mi = int(m.group(1)), int(m.group(2))
    return h * 60 + mi if h < 24 and mi < 60 else None


def normalize_config(raw) -> dict:
    cfg = _default_config()
    if not isinstance(raw, dict):
        return cfg
    if isinstance(raw.get("enabled"), bool):
        cfg["enabled"] = raw["enabled"]
    engine = str(raw.get("engine", "auto")).strip().lower()
    cfg["engine"] = engine if engine in ENGINE_CHOICES else "auto"
    for key, lo, hi in (("rate", 0.5, 2.0), ("volume", 0.0, 1.0)):
        value = raw.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            cfg[key] = min(hi, max(lo, float(value)))
    quiet = raw.get("quiet_hours")
    if isinstance(quiet, (list, tuple)) and len(quiet) == 2:
        a, b = _parse_hhmm(quiet[0]), _parse_hhmm(quiet[1])
        if a is not None and b is not None and a != b:
            cfg["quiet_hours"] = [quiet[0].strip(), quiet[1].strip()]
    return cfg


def _read_agent_json(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _config_path() -> Path:
    from ultron_agent import paths
    return paths.config_file()


# --------------------------------------------------------------------------- engines
# Engine protocol: `name`, `probe()` (silent; raises on failure) and
# `speak(text, rate, volume, cancel)` (blocks until done or `cancel` is set; raises on failure).

class SilentEngine:
    name = "silent"

    def probe(self) -> None:
        return None

    def speak(self, text, rate, volume, cancel) -> None:
        return None


def _ensure_agent_on_path() -> None:
    if str(AGENT_DIR) not in sys.path:
        sys.path.insert(0, str(AGENT_DIR))


def _trust_store() -> None:
    try:
        import truststore
        truststore.inject_into_ssl()
    except Exception:
        pass


def _voice_params() -> dict:
    try:
        return json.loads((AGENT_DIR / "config" / "ultron_voice.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


class UltronEngine:
    """edge-tts Christopher + the ULTRON DSP, played on the default output device."""
    name = "ultron"

    def __init__(self):
        self._reference = None
        self._route = None  # "reference" | "own"

    # -- synthesis
    def _synth_reference(self, text: str):
        import numpy as np
        _ensure_agent_on_path()
        _trust_store()
        if self._reference is None:
            from providers.tts_ultron_reference import UltronReferenceTTS
            self._reference = UltronReferenceTTS({})

        async def run():
            out = bytearray()
            async for packet in self._reference.speak(text):
                out.extend(bytes(packet))
            return bytes(out)

        pcm = asyncio.run(asyncio.wait_for(run(), 30))
        samples = np.frombuffer(pcm[:len(pcm) // 2 * 2], dtype="<i2")
        if not samples.size:
            raise RuntimeError("ULTRON voice returned no audio")
        return samples, 24000

    def _synth_own(self, text: str):
        import edge_tts
        import miniaudio
        import numpy as np
        from pedalboard import (Compressor, Distortion, HighShelfFilter, Limiter, LowShelfFilter,
                                Pedalboard, PitchShift, Reverb)
        _trust_store()
        p = _voice_params()

        async def fetch():
            mp3 = bytearray()
            comm = edge_tts.Communicate(text, "en-US-ChristopherNeural", rate="+15%", pitch="-18Hz")
            async for ev in comm.stream():
                if ev["type"] == "audio":
                    mp3.extend(ev["data"])
            return bytes(mp3)

        mp3 = asyncio.run(asyncio.wait_for(fetch(), 30))
        if not mp3:
            raise RuntimeError("edge-tts returned no audio")
        dec = miniaudio.decode(mp3, output_format=miniaudio.SampleFormat.FLOAT32,
                               nchannels=1, sample_rate=24000)
        x = np.asarray(dec.samples, dtype=np.float32).reshape(1, -1)
        if not x.size:
            raise RuntimeError("decoded audio is empty")
        eq, comp = p.get("eq", {}), p.get("compression", {})
        metal, rev = p.get("metallic", {}), p.get("reverb", {})
        board = Pedalboard([
            PitchShift(semitones=float(p.get("pitch", {}).get("semitones", -3.0))),
            LowShelfFilter(cutoff_frequency_hz=eq.get("low_shelf_hz", 90.0), gain_db=eq.get("low_shelf_db", 3.0)),
            HighShelfFilter(cutoff_frequency_hz=eq.get("high_shelf_hz", 8000.0), gain_db=eq.get("high_shelf_db", -4.0)),
            Compressor(threshold_db=comp.get("threshold_db", -18.0), ratio=comp.get("ratio", 4.0),
                       attack_ms=comp.get("attack_ms", 5.0), release_ms=comp.get("release_ms", 120.0)),
            Distortion(drive_db=metal.get("saturation_drive_db", 8.0) * 0.5),
            Reverb(room_size=rev.get("room_size", 0.25), damping=rev.get("damping", 0.5),
                   wet_level=rev.get("wet", 0.1), dry_level=rev.get("dry", 0.9)),
            Limiter(threshold_db=-1.0),
        ])
        y = board(x, 24000)[0]
        return (np.clip(y, -1.0, 1.0) * 32767).astype("<i2"), 24000

    def _synth(self, text: str):
        if self._route in (None, "reference"):
            try:
                result = self._synth_reference(text)
                self._route = "reference"
                return result
            except Exception as exc:
                if self._route is None:
                    log.info("ULTRON reference chain unavailable (%s: %s); using built-in edge-tts chain",
                             type(exc).__name__, exc)
                else:
                    raise
        result = self._synth_own(text)
        self._route = "own"
        return result

    # -- engine protocol
    def probe(self) -> None:
        import sounddevice as sd
        sd.query_devices(kind="output")  # raises when there is no output device
        self._synth(PROBE_LINE)

    def speak(self, text, rate, volume, cancel) -> None:
        import numpy as np
        import sounddevice as sd
        samples, sr = self._synth(text)
        if cancel.is_set():
            return
        audio = samples.astype(np.float32) / 32768.0
        if abs(rate - 1.0) > 0.01 and audio.size > 1:
            idx = np.arange(0, audio.size - 1, rate)
            audio = np.interp(idx, np.arange(audio.size), audio).astype(np.float32)
        audio = np.clip(audio * float(volume), -1.0, 1.0)
        sd.play(audio, sr)
        try:
            cancel.wait(audio.size / sr + 0.4)
        finally:
            sd.stop()


class SapiEngine:
    """Windows System.Speech through a short PowerShell child process."""
    name = "sapi"
    _SCRIPT = (
        "$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Speech;"
        "$s=New-Object System.Speech.Synthesis.SpeechSynthesizer;"
        "if($env:ULTRON_PROBE){$n=$s.GetInstalledVoices().Count;if($n -lt 1){throw 'no SAPI voices'};"
        "Write-Output \"ok $n\";exit 0};"
        "try{$s.SelectVoice('Microsoft David Desktop')}catch{};"
        "$s.Rate=[int]$env:ULTRON_RATE;$s.Volume=[int]$env:ULTRON_VOL;"
        "try{$s.SpeakSsml($env:ULTRON_SSML)}catch{$s.Speak($env:ULTRON_TEXT)};Write-Output 'ok'"
    )

    def _run(self, env_extra: dict, cancel: threading.Event | None, timeout: float) -> str:
        if os.name != "nt":
            raise RuntimeError("SAPI is only available on Windows")
        env = dict(os.environ, **env_extra)
        proc = subprocess.Popen(
            ["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
             "-Command", self._SCRIPT],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL, env=env,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), text=True)
        deadline = time.monotonic() + timeout
        try:
            while proc.poll() is None:
                if cancel is not None and cancel.is_set():
                    proc.kill()
                    proc.communicate()
                    return "cancelled"
                if time.monotonic() > deadline:
                    proc.kill()
                    proc.communicate()
                    raise TimeoutError("SAPI speech timed out")
                time.sleep(0.05)
            out, err = proc.communicate()
        except BaseException:
            if proc.poll() is None:
                proc.kill()
            raise
        if proc.returncode != 0:
            raise RuntimeError(f"SAPI failed: {(err or out or '').strip()[:200]}")
        return (out or "").strip()

    def probe(self) -> None:
        self._run({"ULTRON_PROBE": "1"}, None, 30)

    def speak(self, text, rate, volume, cancel) -> None:
        sapi_rate = max(-10, min(10, round(-1 + (rate - 1.0) * 10)))
        ssml = ('<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-US">'
                f'<prosody pitch="-18%">{_xml_escape(text)}</prosody></speak>')
        self._run({"ULTRON_RATE": str(sapi_rate), "ULTRON_VOL": str(round(volume * 100)),
                   "ULTRON_SSML": ssml, "ULTRON_TEXT": text}, cancel, 60)


def build_chain(preference: str) -> list:
    if preference == "sapi":
        return [SapiEngine(), SilentEngine()]
    return [UltronEngine(), SapiEngine(), SilentEngine()]


# --------------------------------------------------------------------------- speaker

class _Slot:
    """One engine in the chain and its health."""
    __slots__ = ("engine", "ok", "failed_until")

    def __init__(self, engine):
        self.engine = engine
        self.ok = False
        self.failed_until = 0.0


class _Item:
    __slots__ = ("text", "priority", "cancel")

    def __init__(self, text, priority):
        self.text, self.priority, self.cancel = text, priority, threading.Event()


class Speaker:
    def __init__(self, config=None, *, engines=None, config_path=None,
                 clock=time.monotonic, now=datetime.now, autostart=True):
        self._cfg = normalize_config(config)
        self._config_path = Path(config_path) if config_path else None
        self._clock, self._now = clock, now
        self._slots = [_Slot(e) for e in (engines if engines is not None else build_chain(self._cfg["engine"]))]
        if not self._slots or self._slots[-1].engine.name != "silent":
            self._slots.append(_Slot(SilentEngine()))
        self._cv = threading.Condition()
        self._queue: deque[_Item] = deque()
        self._current: _Item | None = None
        self._recent: dict[str, float] = {}
        self._closed = False
        self._thread: threading.Thread | None = None
        self._active: _Slot | None = None
        self._last_error = ""
        self._spoken = 0
        self._silent_logged = False
        self.ready = threading.Event()
        if autostart and self._cfg["enabled"]:
            self._ensure_thread()

    @classmethod
    def from_config(cls) -> "Speaker":
        try:
            path = _config_path()
            raw = _read_agent_json(path).get("voice")
        except Exception:
            path, raw = None, None
        return cls(raw, config_path=path)

    # -- public API
    @property
    def enabled(self) -> bool:
        return self._cfg["enabled"]

    @property
    def engine(self) -> str:
        slot = self._active
        return slot.engine.name if slot else ""

    def set_enabled(self, value: bool) -> None:
        value = bool(value)
        with self._cv:
            self._cfg["enabled"] = value
        if value:
            self._ensure_thread()
        else:
            self.stop()
        self._persist_enabled(value)

    def say(self, text, priority: str = "normal") -> bool:
        """Queue `text` for speech. Returns whether it was accepted; never raises, never blocks."""
        try:
            if not self._cfg["enabled"] or self._closed:
                return False
            urgent = priority == "urgent"
            clean = clean_text(text)
            if not clean:
                return False
            if not urgent and self._in_quiet_hours():
                return False
            now = self._clock()
            with self._cv:
                self._recent = {t: ts for t, ts in self._recent.items() if now - ts < DUPLICATE_SECONDS}
                if clean in self._recent:
                    return False
                if urgent:
                    waiting = [i for i in self._queue if i.priority == "urgent"]
                    if len(waiting) >= MAX_WAITING_URGENT:
                        self._queue.remove(waiting[-1])
                    self._queue.appendleft(_Item(clean, "urgent"))
                    cur = self._current
                    if cur is not None and cur.priority != "urgent":
                        cur.cancel.set()
                else:
                    if sum(1 for i in self._queue if i.priority != "urgent") >= MAX_WAITING_NORMAL:
                        return False
                    self._queue.append(_Item(clean, "normal"))
                self._recent[clean] = now
                self._cv.notify_all()
            self._ensure_thread()
            return True
        except Exception as exc:
            self._last_error = f"say: {type(exc).__name__}: {exc}"
            return False

    def stop(self) -> None:
        """Silence the current line and drop everything waiting."""
        with self._cv:
            self._queue.clear()
            if self._current is not None:
                self._current.cancel.set()
            self._cv.notify_all()

    def close(self) -> None:
        self._closed = True
        self.stop()

    def wait_idle(self, timeout: float = 30.0) -> bool:
        end = time.monotonic() + timeout
        with self._cv:
            while self._queue or self._current is not None:
                left = end - time.monotonic()
                if left <= 0:
                    return False
                self._cv.wait(min(left, 0.2))
        return True

    def status(self) -> dict:
        with self._cv:
            waiting = len(self._queue)
        return {"enabled": self.enabled, "engine": self.engine, "last_error": self._last_error,
                "spoken_count": self._spoken, "waiting": waiting,
                "quiet_hours": self._cfg["quiet_hours"], "config_engine": self._cfg["engine"]}

    # -- internals
    def _in_quiet_hours(self) -> bool:
        quiet = self._cfg["quiet_hours"]
        if not quiet:
            return False
        a, b = _parse_hhmm(quiet[0]), _parse_hhmm(quiet[1])
        now = self._now()
        minutes = now.hour * 60 + now.minute
        return (a <= minutes < b) if a < b else (minutes >= a or minutes < b)

    def _persist_enabled(self, value: bool) -> None:
        path = self._config_path
        if path is None:
            return
        try:
            data = _read_agent_json(path)
            voice = data.get("voice") if isinstance(data.get("voice"), dict) else {}
            voice["enabled"] = value
            data["voice"] = voice
            tmp = path.with_name(path.name + ".tmp")
            tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
            os.replace(tmp, path)
        except Exception as exc:
            self._last_error = f"persist: {type(exc).__name__}: {exc}"

    def _ensure_thread(self) -> None:
        with self._cv:
            if self._thread is not None and self._thread.is_alive():
                return
            self._thread = threading.Thread(target=self._run, name="ultron-voice", daemon=True)
            self._thread.start()

    def _note_error(self, slot: _Slot, exc: BaseException, what: str) -> None:
        self._last_error = f"{slot.engine.name} {what}: {type(exc).__name__}: {exc}"[:300]
        log.warning("voice engine %s", self._last_error)

    def _select(self) -> _Slot:
        now = self._clock()
        for slot in self._slots:
            if slot.failed_until > now:
                continue
            if not slot.ok:
                try:
                    slot.engine.probe()
                    slot.ok = True
                except Exception as exc:
                    slot.failed_until = self._clock() + RETRY_SECONDS
                    self._note_error(slot, exc, "probe failed")
                    continue
            if slot.engine.name == "silent" and not self._silent_logged:
                self._silent_logged = True
                log.warning("ULTRON voice is silent: no speech engine is working (%s)", self._last_error)
            self._active = slot
            return slot
        return self._slots[-1]

    def _run(self) -> None:
        try:
            if self._cfg["enabled"]:
                self._select()
        except Exception as exc:
            self._last_error = f"select: {type(exc).__name__}: {exc}"
        self.ready.set()
        while True:
            with self._cv:
                while not self._queue and not self._closed:
                    self._cv.wait()
                if self._closed:
                    return
                item = self._queue.popleft()
                self._current = item
            try:
                self._speak(item)
            except Exception as exc:
                self._last_error = f"worker: {type(exc).__name__}: {exc}"
            finally:
                with self._cv:
                    self._current = None
                    self._cv.notify_all()

    def _speak(self, item: _Item) -> None:
        for _ in range(len(self._slots)):
            if item.cancel.is_set():
                return
            slot = self._select()
            if slot.engine.name == "silent":
                return
            try:
                slot.engine.speak(item.text, self._cfg["rate"], self._cfg["volume"], item.cancel)
                if not item.cancel.is_set():
                    self._spoken += 1
                return
            except Exception as exc:
                if item.cancel.is_set():
                    return
                slot.ok = False
                slot.failed_until = self._clock() + RETRY_SECONDS
                self._note_error(slot, exc, "failed")


# --------------------------------------------------------------------------- CLI

def _self_test(play: bool) -> int:
    failures = 0
    for engine in (UltronEngine(), SapiEngine()):
        t0 = time.monotonic()
        try:
            engine.probe()
            detail = f"probe ok in {time.monotonic() - t0:.1f}s"
            if engine.name == "ultron":
                samples, sr = engine._synth(SELF_TEST_LINE)
                detail += f", route={engine._route}, synthesised {samples.size / sr:.2f}s of audio"
            if play:
                engine.speak(SELF_TEST_LINE, 1.0, 0.5, threading.Event())
                detail += ", played"
            print(f"{engine.name}: {detail}")
        except Exception as exc:
            failures += 1
            print(f"{engine.name}: FAILED {type(exc).__name__}: {exc}")
    sp = Speaker.from_config()
    sp.ready.wait(120)
    print(f"auto selects: {sp.engine}")
    sp.close()
    return 0 if sp.engine != "silent" else 1


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="python -m ultron_agent.voice", description=__doc__.split("\n")[0])
    ap.add_argument("--self-test", action="store_true", help="probe every engine (add --play to hear them)")
    ap.add_argument("--play", action="store_true")
    sub = ap.add_subparsers(dest="cmd")
    say = sub.add_parser("say", help="speak a line now")
    say.add_argument("text", nargs="+")
    say.add_argument("--engine", choices=ENGINE_CHOICES, default=None)
    say.add_argument("--priority", choices=("normal", "urgent"), default="urgent")
    sub.add_parser("status", help="show the engine the configured chain selects")
    args = ap.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    if args.self_test:
        return _self_test(args.play)
    if args.cmd == "say":
        raw = {}
        try:
            raw = dict(_read_agent_json(_config_path()).get("voice") or {})
        except Exception:
            pass
        raw.update(enabled=True, quiet_hours=None)
        if args.engine:
            raw["engine"] = args.engine
        sp = Speaker(raw)
        sp.say(" ".join(args.text), args.priority)
        sp.wait_idle(120)
        print(json.dumps(sp.status()))
        sp.close()
        return 0 if sp.status()["spoken_count"] else 1
    if args.cmd == "status":
        sp = Speaker.from_config()
        sp.ready.wait(120)
        print(json.dumps(sp.status()))
        sp.close()
        return 0
    ap.print_help()
    return 2


if __name__ == "__main__":
    sys.exit(main())
