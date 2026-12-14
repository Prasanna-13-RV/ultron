"""Paired phones and their keys.

The laptop is the trust root: a device exists only if it is in this file. Keys are protected
at rest with Windows DPAPI (bound to this Windows user) when available; elsewhere they are
stored as-is in a user-only location.
"""
from __future__ import annotations

import json
import os
import threading
import time
from dataclasses import dataclass
from pathlib import Path

from ultron_agent import crypto, paths

PAIRING_TTL = 600  # seconds a QR stays valid


def _protect(raw: bytes) -> str:
    try:
        import win32crypt  # type: ignore
        return "dpapi:" + crypto.b64e(win32crypt.CryptProtectData(raw, "ultron-device-key", None, None, None, 0))
    except Exception:
        return "raw:" + crypto.b64e(raw)


def _unprotect(blob: str) -> bytes:
    scheme, _, data = blob.partition(":")
    raw = crypto.b64d(data)
    if scheme == "dpapi":
        import win32crypt  # type: ignore
        return win32crypt.CryptUnprotectData(raw, None, None, None, 0)[1]
    if scheme == "raw":
        return raw
    raise ValueError("unknown key storage scheme")


@dataclass
class Device:
    id: str
    label: str
    key: bytes
    status: str          # "active" | "pending"
    created: float
    expires: float = 0.0  # pending offers only
    last_seen: float = 0.0


class DeviceRegistry:
    def __init__(self, path: Path | None = None, clock=time.time):
        self._path = Path(path) if path else paths.devices_file()
        self._clock = clock
        self._lock = threading.RLock()

    # ── storage ──────────────────────────────────────────────────────────────
    def _read(self) -> dict:
        try:
            return json.loads(self._path.read_text(encoding="utf-8")).get("devices", {})
        except (FileNotFoundError, ValueError):
            return {}

    def _write(self, devices: dict) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self._path.with_suffix(".tmp")
        tmp.write_text(json.dumps({"devices": devices}, indent=2), encoding="utf-8")
        os.replace(tmp, self._path)

    @staticmethod
    def _device(did: str, row: dict) -> Device:
        return Device(id=did, label=row.get("label", ""), key=_unprotect(row["key"]),
                      status=row.get("status", "active"), created=row.get("created", 0.0),
                      expires=row.get("expires", 0.0), last_seen=row.get("lastSeen", 0.0))

    # ── pairing ──────────────────────────────────────────────────────────────
    def create_offer(self, label: str = "Phone", ttl: float = PAIRING_TTL) -> Device:
        """A new device that becomes active when its first valid message arrives."""
        label = " ".join(str(label or "Phone").split())[:40] or "Phone"
        did, key, now = crypto.new_id(), crypto.new_master_key(), self._clock()
        with self._lock:
            devices = self._read()
            for k in [k for k, v in devices.items()
                      if v.get("status") == "pending" and v.get("expires", 0) < now]:
                del devices[k]
            devices[did] = {"label": label, "key": _protect(key), "status": "pending",
                            "created": now, "expires": now + ttl}
            self._write(devices)
        return Device(did, label, key, "pending", now, now + ttl)

    def get(self, device_id: str) -> Device | None:
        """The device, if it is active or a still-valid pending offer."""
        if not crypto.valid_id(device_id):
            return None
        with self._lock:
            row = self._read().get(device_id)
            if not row:
                return None
            if row.get("status") == "pending" and row.get("expires", 0) < self._clock():
                return None
            try:
                return self._device(device_id, row)
            except Exception:
                return None

    def touch(self, device_id: str) -> None:
        """Called after a message from this device authenticated: activates a pending offer."""
        with self._lock:
            devices = self._read()
            row = devices.get(device_id)
            if not row:
                return
            row["status"] = "active"
            row.pop("expires", None)
            row["lastSeen"] = self._clock()
            self._write(devices)

    def revoke(self, device_id: str) -> bool:
        with self._lock:
            devices = self._read()
            if device_id not in devices:
                return False
            del devices[device_id]
            self._write(devices)
            return True

    def list(self) -> list[Device]:
        out = []
        with self._lock:
            for did, row in self._read().items():
                try:
                    out.append(self._device(did, row))
                except Exception:
                    continue
        return out


def pairing_url(pwa_url: str, office_id: str, device: Device) -> str:
    """The link the QR encodes. Secrets live in the fragment, which browsers never send anywhere."""
    from urllib.parse import quote
    base = pwa_url.rstrip("/")
    return (f"{base}/#/pair?o={quote(office_id, safe='')}&d={device.id}"
            f"&k={crypto.b64e(device.key)}&n={quote(device.label, safe='')}")
