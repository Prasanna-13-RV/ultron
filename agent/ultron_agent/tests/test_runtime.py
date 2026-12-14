import time
import unittest

from core import outcome
from ultron_agent import crypto
from ultron_agent.tests.helpers import Env, wait_for

LISTING = lambda p: outcome.done("file_controller", files="a.txt, b.txt")
DELETE = lambda p: outcome.done("file_controller", deleted=p.get("path", ""))
SEARCH = lambda p: outcome.done("web_search", answer="42")

CALL_SEARCH = {"text": "Searching.", "calls": [{"name": "web_search", "args": {"query": "meaning of life"}}]}
CALL_DELETE = {"text": "Deleting the file.", "calls": [{"name": "file_controller",
                                                         "args": {"action": "delete", "path": "C:/tmp/old.txt"}}]}
FINAL = lambda text: {"text": text, "calls": []}


class RuntimeFlowTests(unittest.TestCase):
    def make(self, replies, timeout=30.0):
        env = Env(replies, {"web_search": SEARCH, "file_controller": DELETE}, approval_timeout=timeout)
        self.addCleanup(env.close)
        return env

    def test_read_only_task_runs_without_approval_and_reports_the_result(self):
        env = self.make([CALL_SEARCH, FINAL("The answer is 42.")])
        job = env.phone.send_job("what is the meaning of life")
        self.assertTrue(env.phone.messages("ack", job)[0]["accepted"])
        res = wait_for(lambda: env.phone.result(job))
        self.assertEqual(res, {"status": "done", "text": "The answer is 42."})
        self.assertEqual(env.phone.state(job), "done")
        self.assertEqual([c[0] for c in env.actions.calls], ["web_search"])
        self.assertIsNone(env.phone.approval_request(job))
        kinds = [k for k, _ in env.phone.events(job)]
        self.assertIn("tool", kinds)
        self.assertEqual(kinds[-1], "result")

    def test_a_risky_action_waits_for_approval_then_runs(self):
        env = self.make([CALL_DELETE, FINAL("Deleted old.txt.")])
        job = env.phone.send_job("delete old.txt")
        req = wait_for(lambda: env.phone.approval_request(job))
        self.assertEqual(req["risk"], "danger")
        self.assertIn("delete", req["summary"])
        self.assertEqual(env.phone.state(job), "awaiting_approval")
        self.assertEqual(env.actions.calls, [])                          # nothing ran yet
        env.phone.respond(job, req["approvalId"], "approve")
        res = wait_for(lambda: env.phone.result(job))
        self.assertEqual(res["status"], "done")
        self.assertEqual([c[0] for c in env.actions.calls], ["file_controller"])

    def test_denied_action_never_runs_and_the_model_is_told(self):
        env = self.make([CALL_DELETE, FINAL("I did not delete it; you denied it.")])
        job = env.phone.send_job("delete old.txt")
        req = wait_for(lambda: env.phone.approval_request(job))
        env.phone.respond(job, req["approvalId"], "deny")
        wait_for(lambda: env.phone.result(job))
        self.assertEqual(env.actions.calls, [])
        self.assertIn("denied", str(env.store.audit_log(job)))

    def test_no_answer_denies_after_the_timeout(self):
        env = self.make([CALL_DELETE, FINAL("Not deleted: no answer.")], timeout=0.8)
        job = env.phone.send_job("delete old.txt")
        wait_for(lambda: env.phone.result(job))
        self.assertEqual(env.actions.calls, [])
        texts = [b.get("text", "") for k, b in env.phone.events(job) if k == "progress"]
        self.assertTrue(any("No answer" in t for t in texts))

    def test_cancel_while_waiting_for_approval(self):
        env = self.make([CALL_DELETE, FINAL("unused")])
        job = env.phone.send_job("delete old.txt")
        wait_for(lambda: env.phone.approval_request(job))
        env.rt.handle({"op": "cancel", "jobId": job})
        res = wait_for(lambda: env.phone.result(job))
        self.assertEqual(res["status"], "cancelled")
        self.assertEqual(env.actions.calls, [])


class RuntimeSecurityTests(unittest.TestCase):
    def make(self, replies=None):
        env = Env(replies or [FINAL("ok")], {"web_search": SEARCH, "file_controller": DELETE}, approval_timeout=30)
        self.addCleanup(env.close)
        return env

    def test_wrong_key_is_rejected_and_nothing_runs(self):
        env = self.make()
        job = env.phone.send_job("do something", key=crypto.new_master_key())
        ack = env.phone.messages("ack", job)[0]
        self.assertEqual((ack["accepted"], ack["errorCode"]), (False, "bad_auth"))
        self.assertEqual(env.model.calls, [])
        self.assertIsNone(env.store.get(job))

    def test_unknown_device_is_rejected(self):
        env = self.make()
        job = env.phone.send_job("hi", device_id=crypto.new_id())
        self.assertEqual(env.phone.messages("ack", job)[0]["errorCode"], "unknown_device")

    def test_revoked_device_is_rejected(self):
        env = self.make()
        env.devices.revoke(env.phone.device.id)
        job = env.phone.send_job("hi")
        self.assertEqual(env.phone.messages("ack", job)[0]["errorCode"], "unknown_device")

    def test_replayed_job_runs_only_once(self):
        env = self.make([FINAL("first")])
        job = env.phone.send_job("hi")
        wait_for(lambda: env.phone.result(job))
        env.phone.send_job("hi", job_id=job)                          # the same job id again
        time.sleep(0.5)
        acks = env.phone.messages("ack", job)
        self.assertTrue(all(a["accepted"] for a in acks))
        self.assertEqual(len(env.model.calls), 1)                      # the model was asked once
        self.assertEqual(len([k for k, _ in env.phone.events(job) if k == "result"]), 1)

    def test_stale_timestamp_is_refused(self):
        env = self.make()
        job = env.phone.send_job("hi", ts=int(time.time() * 1000) - 3_600_000)
        self.assertFalse(env.phone.messages("ack", job)[0]["accepted"])
        self.assertEqual(env.model.calls, [])

    def test_job_cannot_be_moved_to_another_device_or_job_id(self):
        env = self.make()
        other = env.devices.create_offer("Other")
        job = crypto.new_id()
        env_a = crypto.seal(env.phone.device.key, crypto.C2L, env.phone.device.id, job, "job",
                            {"text": "hi", "ts": int(time.time() * 1000)})
        now = int(time.time() * 1000)
        env.rt.handle({"op": "job", "jobId": job, "deviceId": other.id, "origin": "pwa",
                       "createdAt": now, "expiresAt": now + 1000, "env": env_a})
        self.assertEqual(env.phone.messages("ack", job)[0]["errorCode"], "bad_auth")

    def test_forged_or_replayed_approvals_do_nothing(self):
        env = self.make([CALL_DELETE, FINAL("done")])
        job = env.phone.send_job("delete old.txt")
        req = wait_for(lambda: env.phone.approval_request(job))
        env.phone.respond(job, req["approvalId"], "approve", key=crypto.new_master_key())   # wrong key
        env.phone.respond(job, crypto.new_id(), "approve")                                   # wrong approval id
        time.sleep(0.5)
        self.assertEqual(env.actions.calls, [])
        self.assertEqual(env.phone.state(job), "awaiting_approval")
        env.phone.respond(job, req["approvalId"], "approve")                                 # the real one
        wait_for(lambda: env.phone.result(job))
        self.assertEqual(len(env.actions.calls), 1)
        env.phone.respond(job, req["approvalId"], "approve")                                 # replay: ignored
        time.sleep(0.3)
        self.assertEqual(len(env.actions.calls), 1)

    def test_an_approval_for_one_job_cannot_approve_another(self):
        env = self.make([CALL_DELETE, FINAL("x")])
        job1 = env.phone.send_job("delete a")
        req = wait_for(lambda: env.phone.approval_request(job1))
        job2 = crypto.new_id()
        # a valid approval for this approval id, sealed for a different job id
        sealed = crypto.seal(env.phone.device.key, crypto.C2L, env.phone.device.id, job2, "approval",
                             {"decision": "approve", "ts": int(time.time() * 1000)}, ref=req["approvalId"])
        env.rt.handle({"op": "response", "jobId": job1, "approvalId": req["approvalId"],
                       "deviceId": env.phone.device.id, "env": sealed})
        time.sleep(0.4)
        self.assertEqual(env.actions.calls, [])

    def test_telegram_can_read_but_never_approve(self):
        env = self.make([CALL_DELETE, FINAL("I could not delete it from Telegram.")])
        job = crypto.new_id()
        env.rt.handle({"op": "job", "jobId": job, "origin": "telegram", "chatId": "42", "createdAt": 0,
                       "text": "delete old.txt"})
        wait_for(lambda: env.phone.messages("telegram"))
        self.assertEqual(env.actions.calls, [])
        self.assertEqual(env.phone.messages("event"), [])             # no events: Telegram has no key
        self.assertIn("could not delete", env.phone.messages("telegram")[-1]["text"])
        self.assertIn("refused", str(env.store.audit_log(job)))

    def test_auth_failures_raise_one_alert(self):
        env = self.make()
        for _ in range(3):
            env.phone.send_job("x", key=crypto.new_master_key())
        alerts = [m for m in env.outbox if m.get("op") == "notify" and m.get("urgent")]
        self.assertEqual(len(alerts), 1)


if __name__ == "__main__":
    unittest.main()
