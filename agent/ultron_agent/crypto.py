"""End-to-end encryption between the phone and this agent.

The cloud (Firestore, Telegram) only ever sees ciphertext. Every paired device has its own
32-byte master key, handed over once in the pairing QR. Two directional keys are derived from
it so a message can never be reflected back at its sender:

    c2l  client -> laptop   (jobs, approvals)
    l2c  laptop -> client   (events, results)

Each message is AES-256-GCM with a random 96-bit nonce. The GCM tag authenticates the message,
and the associated data binds it to a device, a job, a kind and a reference id, so a valid
ciphertext cannot be moved to another job or turned into an approval. See protocol/PROTOCOL.md.
"""
from __future__ import annotations

import base64
import json
import os
import re
from typing import Any

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

VERSION = 1
C2L = "c2l"
L2C = "l2c"
_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
MAX_PLAINTEXT = 64 * 1024


class CryptoError(Exception):
    """The message is malformed, was not made with this device's key, or was tampered with."""


def b64e(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def b64d(text: str) -> bytes:
    if not isinstance(text, str) or not re.fullmatch(r"[A-Za-z0-9_-]*", text):
        raise CryptoError("not base64url")
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def valid_id(value: Any) -> bool:
    return isinstance(value, str) and bool(_ID_RE.match(value))


def new_id() -> str:
    """128 random bits, base64url — used for device ids, job ids and approval ids."""
    return b64e(os.urandom(16))


def new_master_key() -> bytes:
    return os.urandom(32)


def derive(master: bytes, direction: str) -> bytes:
    if len(master) != 32:
        raise CryptoError("master key must be 32 bytes")
    if direction not in (C2L, L2C):
        raise CryptoError("unknown direction")
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=None,
                info=f"ultron/v1/{direction}".encode()).derive(master)


def aad(direction: str, device_id: str, job_id: str, kind: str, ref: str = "") -> bytes:
    for part in (device_id, job_id):
        if not valid_id(part):
            raise CryptoError("bad id")
    if ref and not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", ref):
        raise CryptoError("bad ref")
    if kind not in ("job", "approval", "event"):
        raise CryptoError("bad kind")
    return f"ultron/v1|{direction}|{device_id}|{job_id}|{kind}|{ref}".encode()


def seal(master: bytes, direction: str, device_id: str, job_id: str, kind: str, payload: dict,
         ref: str = "", nonce: bytes | None = None) -> dict:
    """Encrypt a JSON payload into an envelope {v, n, c}. `nonce` is for test vectors only."""
    raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    if len(raw) > MAX_PLAINTEXT:
        raise CryptoError("payload too large")
    nonce = nonce or os.urandom(12)
    ct = AESGCM(derive(master, direction)).encrypt(nonce, raw, aad(direction, device_id, job_id, kind, ref))
    return {"v": VERSION, "n": b64e(nonce), "c": b64e(ct)}


def open_(master: bytes, direction: str, device_id: str, job_id: str, kind: str, env: Any,
          ref: str = "") -> dict:
    """Decrypt and authenticate an envelope. Raises CryptoError on any problem."""
    if not isinstance(env, dict) or env.get("v") != VERSION:
        raise CryptoError("unsupported envelope")
    nonce, ct = b64d(env.get("n", "")), b64d(env.get("c", ""))
    if len(nonce) != 12 or not 16 <= len(ct) <= MAX_PLAINTEXT + 16:
        raise CryptoError("bad envelope size")
    try:
        raw = AESGCM(derive(master, direction)).decrypt(nonce, ct, aad(direction, device_id, job_id, kind, ref))
    except InvalidTag:
        raise CryptoError("authentication failed") from None
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise CryptoError("payload is not JSON") from None
    if not isinstance(data, dict):
        raise CryptoError("payload is not an object")
    return data
