"""Regenerates protocol/test-vectors.json. Run from agent/:  .venv\\Scripts\\python.exe -m ultron_agent.make_vectors"""
from __future__ import annotations

import json
from pathlib import Path

from ultron_agent import crypto

OUT = Path(__file__).resolve().parents[2] / "protocol" / "test-vectors.json"

MASTER = bytes(range(32))
DEVICE = "dev0123456789ABCD"
JOB = "job0123456789ABCD"


def build() -> dict:
    cases = []

    def add(name, direction, kind, payload, ref="", nonce_byte=1):
        nonce = bytes([nonce_byte] * 12)
        env = crypto.seal(MASTER, direction, DEVICE, JOB, kind, payload, ref=ref, nonce=nonce)
        cases.append({"name": name, "direction": direction, "kind": kind, "ref": ref,
                      "plaintext": payload, "envelope": env,
                      "aad": crypto.aad(direction, DEVICE, JOB, kind, ref).decode()})

    add("job command", crypto.C2L, "job", {"text": "organise my Downloads folder", "ts": 1760000000000, "mode": "auto"}, nonce_byte=1)
    add("approval decision", crypto.C2L, "approval", {"decision": "approve", "ts": 1760000001000}, ref="appr0123456789AB", nonce_byte=2)
    add("progress event", crypto.L2C, "event", {"text": "Listing files… ünïcode ✓"}, ref="1", nonce_byte=3)
    add("result event", crypto.L2C, "event", {"status": "done", "text": "Moved 12 files."}, ref="7", nonce_byte=4)
    return {
        "description": "Interop vectors for ULTRON end-to-end encryption. See PROTOCOL.md section 3.",
        "masterKeyHex": MASTER.hex(),
        "masterKeyB64u": crypto.b64e(MASTER),
        "deviceId": DEVICE,
        "jobId": JOB,
        "derived": {"c2lHex": crypto.derive(MASTER, crypto.C2L).hex(),
                    "l2cHex": crypto.derive(MASTER, crypto.L2C).hex()},
        "cases": cases,
    }


if __name__ == "__main__":
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(build(), indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print("wrote", OUT)
