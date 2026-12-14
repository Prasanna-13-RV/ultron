import json
import unittest
from pathlib import Path

from ultron_agent import crypto

VECTORS = json.loads((Path(__file__).resolve().parents[3] / "protocol" / "test-vectors.json").read_text(encoding="utf-8"))
KEY = bytes.fromhex(VECTORS["masterKeyHex"])
DEV, JOB = VECTORS["deviceId"], VECTORS["jobId"]


class VectorTests(unittest.TestCase):
    def test_derived_keys_match(self):
        self.assertEqual(crypto.derive(KEY, crypto.C2L).hex(), VECTORS["derived"]["c2lHex"])
        self.assertEqual(crypto.derive(KEY, crypto.L2C).hex(), VECTORS["derived"]["l2cHex"])

    def test_every_vector_decrypts_and_reseals_identically(self):
        for case in VECTORS["cases"]:
            with self.subTest(case["name"]):
                got = crypto.open_(KEY, case["direction"], DEV, JOB, case["kind"], case["envelope"], ref=case["ref"])
                self.assertEqual(got, case["plaintext"])
                again = crypto.seal(KEY, case["direction"], DEV, JOB, case["kind"], case["plaintext"],
                                    ref=case["ref"], nonce=crypto.b64d(case["envelope"]["n"]))
                self.assertEqual(again, case["envelope"])


class TamperTests(unittest.TestCase):
    def setUp(self):
        self.env = crypto.seal(KEY, crypto.C2L, DEV, JOB, "job", {"text": "hi"})

    def opens(self, **over):
        a = dict(master=KEY, direction=crypto.C2L, device_id=DEV, job_id=JOB, kind="job", env=self.env, ref="")
        a.update(over)
        return crypto.open_(a["master"], a["direction"], a["device_id"], a["job_id"], a["kind"], a["env"], ref=a["ref"])

    def test_roundtrip(self):
        self.assertEqual(self.opens(), {"text": "hi"})

    def test_rejects_every_kind_of_mismatch(self):
        other_job = crypto.new_id()
        for name, over in {
            "wrong device": {"device_id": "devXXXXXXXXXXXXXX"},
            "wrong job": {"job_id": other_job},
            "wrong kind": {"kind": "approval", "ref": "abcdefgh"},
            "wrong direction": {"direction": crypto.L2C},
            "wrong ref": {"ref": "abcdefgh"},
            "wrong key": {"master": bytes(32)},
        }.items():
            with self.subTest(name), self.assertRaises(crypto.CryptoError):
                self.opens(**over)

    def test_rejects_flipped_ciphertext_and_garbage(self):
        c = bytearray(crypto.b64d(self.env["c"]))
        c[0] ^= 1
        with self.assertRaises(crypto.CryptoError):
            self.opens(env={**self.env, "c": crypto.b64e(bytes(c))})
        for bad in (None, {}, {"v": 2, "n": "", "c": ""}, {"v": 1, "n": "!!", "c": "x"}, "text"):
            with self.subTest(repr(bad)), self.assertRaises(crypto.CryptoError):
                self.opens(env=bad)

    def test_an_approval_cannot_be_made_from_a_job_envelope(self):
        with self.assertRaises(crypto.CryptoError):
            crypto.open_(KEY, crypto.C2L, DEV, JOB, "approval", self.env, ref="abcdefgh")


if __name__ == "__main__":
    unittest.main()
