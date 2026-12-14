"""Job bookkeeping that must survive a restart: which jobs were seen (replay protection),
their state, the event sequence numbers, and an audit trail of what was actually done."""
from __future__ import annotations

import sqlite3
import threading
import time
from pathlib import Path

from ultron_agent import paths

TERMINAL = ("done", "failed", "cancelled", "rejected")


class JobStore:
    def __init__(self, path: Path | None = None, clock=time.time):
        self._clock = clock
        self._lock = threading.RLock()
        self._db = sqlite3.connect(str(path or paths.db_file()), check_same_thread=False)
        self._db.executescript("""
            CREATE TABLE IF NOT EXISTS jobs(
                job_id TEXT PRIMARY KEY, device_id TEXT, origin TEXT, chat_id TEXT, state TEXT,
                task_id TEXT, seq INTEGER NOT NULL DEFAULT 0, created REAL, updated REAL);
            CREATE TABLE IF NOT EXISTS audit(
                id INTEGER PRIMARY KEY AUTOINCREMENT, at REAL, job_id TEXT, kind TEXT, detail TEXT);
        """)
        self._db.commit()

    def register(self, job_id: str, device_id: str | None, origin: str, chat_id: str = "") -> bool:
        """True if the job is new. False means this job id has been seen before (replay or resend)."""
        now = self._clock()
        with self._lock:
            try:
                self._db.execute(
                    "INSERT INTO jobs(job_id, device_id, origin, chat_id, state, created, updated) "
                    "VALUES(?,?,?,?,?,?,?)", (job_id, device_id, origin, chat_id, "accepted", now, now))
                self._db.commit()
                return True
            except sqlite3.IntegrityError:
                return False

    def get(self, job_id: str) -> dict | None:
        with self._lock:
            row = self._db.execute(
                "SELECT job_id, device_id, origin, chat_id, state, task_id, seq FROM jobs WHERE job_id=?",
                (job_id,)).fetchone()
        if not row:
            return None
        keys = ("job_id", "device_id", "origin", "chat_id", "state", "task_id", "seq")
        return dict(zip(keys, row))

    def set_state(self, job_id: str, state: str, task_id: str | None = None) -> None:
        with self._lock:
            if task_id is not None:
                self._db.execute("UPDATE jobs SET state=?, task_id=?, updated=? WHERE job_id=?",
                                 (state, task_id, self._clock(), job_id))
            else:
                self._db.execute("UPDATE jobs SET state=?, updated=? WHERE job_id=?",
                                 (state, self._clock(), job_id))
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
                "SELECT job_id FROM jobs WHERE state NOT IN (%s)" % ",".join("?" * len(TERMINAL)),
                TERMINAL).fetchall()
        return [self.get(r[0]) for r in rows]

    def audit(self, job_id: str, kind: str, detail: str) -> None:
        with self._lock:
            self._db.execute("INSERT INTO audit(at, job_id, kind, detail) VALUES(?,?,?,?)",
                             (self._clock(), job_id, kind, str(detail)[:2000]))
            self._db.commit()

    def audit_log(self, job_id: str | None = None, limit: int = 100) -> list[dict]:
        q, args = "SELECT at, job_id, kind, detail FROM audit", ()
        if job_id:
            q, args = q + " WHERE job_id=?", (job_id,)
        with self._lock:
            rows = self._db.execute(q + " ORDER BY id DESC LIMIT ?", args + (limit,)).fetchall()
        return [{"at": r[0], "job_id": r[1], "kind": r[2], "detail": r[3]} for r in rows]

    def close(self) -> None:
        with self._lock:
            self._db.close()
