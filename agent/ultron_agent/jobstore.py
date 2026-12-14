"""Job bookkeeping that must survive a restart: which jobs were seen (replay protection),
their state, the event sequence numbers, an audit trail of what was actually done, and a few
settings (like "paused") that a restart must keep."""
from __future__ import annotations

import sqlite3
import threading
import time
from pathlib import Path

from ultron_agent import paths

TERMINAL = ("done", "failed", "cancelled", "rejected")
_KEYS = ("job_id", "device_id", "origin", "chat_id", "state", "task_id", "seq", "title", "created", "finished",
         "result")
_COLUMNS = ", ".join(_KEYS)
RESULT_KEEP = 4000


class JobStore:
    def __init__(self, path: Path | None = None, clock=time.time):
        self._clock = clock
        self._lock = threading.RLock()
        self._listeners: list = []
        self._db = sqlite3.connect(str(path or paths.db_file()), check_same_thread=False)
        self._db.executescript("""
            CREATE TABLE IF NOT EXISTS jobs(
                job_id TEXT PRIMARY KEY, device_id TEXT, origin TEXT, chat_id TEXT, state TEXT,
                task_id TEXT, seq INTEGER NOT NULL DEFAULT 0, created REAL, updated REAL);
            CREATE TABLE IF NOT EXISTS audit(
                id INTEGER PRIMARY KEY AUTOINCREMENT, at REAL, job_id TEXT, kind TEXT, detail TEXT);
            CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
        """)
        have = {r[1] for r in self._db.execute("PRAGMA table_info(jobs)")}
        for col, decl in (("title", "TEXT DEFAULT ''"), ("finished", "REAL DEFAULT 0"), ("result", "TEXT DEFAULT ''")):
            if col not in have:
                self._db.execute(f"ALTER TABLE jobs ADD COLUMN {col} {decl}")
        self._db.commit()

    def register(self, job_id: str, device_id: str | None, origin: str, chat_id: str = "",
                 title: str = "") -> bool:
        """True if the job is new. False means this job id has been seen before (replay or resend)."""
        now = self._clock()
        with self._lock:
            try:
                self._db.execute(
                    "INSERT INTO jobs(job_id, device_id, origin, chat_id, state, created, updated, title) "
                    "VALUES(?,?,?,?,?,?,?,?)", (job_id, device_id, origin, chat_id, "accepted", now, now,
                                                 " ".join(str(title or "").split())[:80]))
                self._db.commit()
                return True
            except sqlite3.IntegrityError:
                return False

    def _row(self, row) -> dict | None:
        return dict(zip(_KEYS, row)) if row else None

    def get(self, job_id: str) -> dict | None:
        with self._lock:
            row = self._db.execute(f"SELECT {_COLUMNS} FROM jobs WHERE job_id=?", (job_id,)).fetchone()
        return self._row(row)

    def recent(self, limit: int = 20) -> list[dict]:
        with self._lock:
            rows = self._db.execute(f"SELECT {_COLUMNS} FROM jobs ORDER BY rowid DESC LIMIT ?",
                                    (int(limit),)).fetchall()
        return [self._row(r) for r in rows]

    def set_state(self, job_id: str, state: str, task_id: str | None = None, result: str | None = None) -> None:
        now = self._clock()
        sets, args = ["state=?", "updated=?"], [state, now]
        if task_id is not None:
            sets.append("task_id=?")
            args.append(task_id)
        if state in TERMINAL:
            sets.append("finished=?")
            args.append(now)
        if result is not None:
            sets.append("result=?")
            args.append(str(result)[:RESULT_KEEP])
        with self._lock:
            self._db.execute(f"UPDATE jobs SET {', '.join(sets)} WHERE job_id=?", (*args, job_id))
            self._db.commit()

    def next_seq(self, job_id: str) -> int:
        with self._lock:
            self._db.execute("UPDATE jobs SET seq = seq + 1 WHERE job_id=?", (job_id,))
            row = self._db.execute("SELECT seq FROM jobs WHERE job_id=?", (job_id,)).fetchone()
            self._db.commit()
        return int(row[0]) if row else 0

    def unfinished(self) -> list[dict]:
        with self._lock:
            rows = self._db.execute(
                f"SELECT {_COLUMNS} FROM jobs WHERE state NOT IN (%s)" % ",".join("?" * len(TERMINAL)),
                TERMINAL).fetchall()
        return [self._row(r) for r in rows]

    # ── audit ────────────────────────────────────────────────────────────────
    def listen(self, fn) -> None:
        """fn(entry) is called after every audit line (from whatever thread wrote it); it must not raise."""
        self._listeners.append(fn)

    def audit(self, job_id: str, kind: str, detail: str) -> None:
        now, detail = self._clock(), str(detail)[:2000]
        with self._lock:
            self._db.execute("INSERT INTO audit(at, job_id, kind, detail) VALUES(?,?,?,?)",
                             (now, job_id, kind, detail))
            self._db.commit()
        entry = {"at": now, "job_id": job_id, "kind": kind, "detail": detail}
        for fn in list(self._listeners):
            try:
                fn(entry)
            except Exception:
                pass

    def audit_log(self, job_id: str | None = None, limit: int = 100) -> list[dict]:
        q, args = "SELECT at, job_id, kind, detail FROM audit", ()
        if job_id:
            q, args = q + " WHERE job_id=?", (job_id,)
        with self._lock:
            rows = self._db.execute(q + " ORDER BY id DESC LIMIT ?", args + (limit,)).fetchall()
        return [{"at": r[0], "job_id": r[1], "kind": r[2], "detail": r[3]} for r in rows]

    # ── settings ─────────────────────────────────────────────────────────────
    def get_meta(self, key: str, default: str | None = None) -> str | None:
        with self._lock:
            row = self._db.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
        return row[0] if row else default

    def set_meta(self, key: str, value: str) -> None:
        with self._lock:
            self._db.execute("INSERT INTO meta(key, value) VALUES(?,?) "
                             "ON CONFLICT(key) DO UPDATE SET value=excluded.value", (key, str(value)))
            self._db.commit()

    def close(self) -> None:
        with self._lock:
            self._db.close()
