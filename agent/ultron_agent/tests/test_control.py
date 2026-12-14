import json
import tempfile
import time
import unittest
from pathlib import Path

from core import outcome
from ultron_agent import crypto
from ultron_agent.devices import DeviceRegistry
from ultron_agent.jobstore import JobStore
from ultron_agent.router import Router, ScriptedModel
from ultron_agent.runtime import Runtime
from ultron_agent.tests.helpers import Env, FakeActions, wait_for

OPEN = lambda p: outcome.done("open_app", app=p.get("app_name", ""))
DELETE = lambda p: outcome.done("file_controller", did=p.get("action", ""), path=p.get("path", ""))
SEARCH = lambda p: outcome.done("web_search", answer="42")
FINAL = lambda text: {"text": text, "calls": []}
call = lambda name, **args: {"text": "", "calls": [{"name": name, "args": args}]}

FLOW = {"id": "daily-report", "name": "Daily report", "description": "Make the report", "icon": "file",
        "params": [{"key": "where", "label": "Where", "type": "text", "default": "the desk"}],
        "prompt": "Make the report for {{where}}.", "tools": ["web_search"],
        "grants": [{"tool": "web_search", "risk": "write", "why": "Look things up"}], "mode": "auto"}


class ControlBase(unittest.TestCase):
    def make(self, replies=None, handlers=None, timeout=30.0, speak=None):
        env = Env(replies or [FINAL("ok")], handlers or {"web_search": SEARCH, "file_controller": DELETE,
                                                         "open_app": OPEN}, approval_timeout=timeout, speak=speak)
        self.addCleanup(env.close)
        return env

    def answer(self, env, job):
        return wait_for(lambda: env.phone.result(job))

    def approve_next(self, env, job, decision="approve"):
        req = wait_for(lambda: env.phone.approval_request(job))
        env.phone.respond(job, req["approvalId"], decision)
        return req


class ControlOpTests(ControlBase):
    def test_workflow_list_answers_directly_without_a_model(self):
        env = self.make()
        env.workflows.save(FLOW)
        job = env.phone.control("workflow.list")
        self.assertTrue(env.phone.messages("ack", job)[0]["accepted"])
        res = self.answer(env, job)
        self.assertEqual(res["status"], "done")
        self.assertEqual([w["id"] for w in res["data"]["workflows"]], ["daily-report"])
        self.assertEqual(env.phone.state(job), "done")
        self.assertEqual(env.model.calls, [])
        self.assertIsNone(env.phone.approval_request(job))

    def test_workflow_save_needs_a_write_approval_then_stores_it(self):
        env = self.make()
        job = env.phone.control("workflow.save", definition=FLOW)
        req = self.approve_next(env, job)
        self.assertEqual((req["type"], req["risk"], req["scopes"], req["tool"]),
                         ("approve", "write", ["once"], "workflow.save"))
        self.assertIn("Daily report", req["summary"])
        res = self.answer(env, job)
        self.assertEqual((res["status"], res["data"]["workflow"]["id"]), ("done", "daily-report"))
        self.assertEqual(env.workflows.get("daily-report")["name"], "Daily report")
        self.assertEqual(env.model.calls, [])

    def test_workflow_save_denied_or_invalid_stores_nothing(self):
        env = self.make()
        job = env.phone.control("workflow.save", definition=FLOW)
        self.approve_next(env, job, "deny")
        self.assertEqual(self.answer(env, job)["status"], "failed")
        self.assertIsNone(env.workflows.get("daily-report"))
        invalid = env.phone.control("workflow.save", definition={**FLOW, "tools": ["rm_rf"]})
        res = self.answer(env, invalid)
        self.assertEqual(res["status"], "failed")
        self.assertIn("unknown tool", res["text"])
        self.assertIsNone(env.phone.approval_request(invalid))          # nothing to approve
        no_def = env.phone.control("workflow.save", definition="nope")
        self.assertEqual(env.phone.messages("ack", no_def)[0]["errorCode"], "bad_request")

    def test_workflow_delete_needs_approval(self):
        env = self.make()
        env.workflows.save(FLOW)
        job = env.phone.control("workflow.delete", workflow={"id": "daily-report"})
        req = self.approve_next(env, job, "deny")
        self.assertEqual((req["type"], req["risk"]), ("approve", "write"))
        self.assertEqual(self.answer(env, job)["status"], "failed")
        self.assertIsNotNone(env.workflows.get("daily-report"))
        job = env.phone.control("workflow.delete", workflow={"id": "daily-report"})
        self.approve_next(env, job)
        res = self.answer(env, job)
        self.assertEqual((res["status"], res["data"]), ("done", {"deleted": "daily-report"}))
        self.assertIsNone(env.workflows.get("daily-report"))
        missing = env.phone.control("workflow.delete", workflow={"id": "no-such-flow"})
        self.assertEqual(self.answer(env, missing)["status"], "failed")

    def test_cancelling_a_pending_save_ends_the_job(self):
        env = self.make()
        job = env.phone.control("workflow.save", definition=FLOW)
        wait_for(lambda: env.phone.approval_request(job))
        env.rt.handle({"op": "cancel", "jobId": job})
        self.assertEqual(self.answer(env, job)["status"], "cancelled")
        self.assertIsNone(env.workflows.get("daily-report"))

    def test_workflow_run_with_missing_or_unknown_input_fails_cleanly(self):
        env = self.make()
        env.workflows.save({**FLOW, "params": [{"key": "where", "label": "Where", "type": "text", "required": True}]})
        job = env.phone.control("workflow.run", workflow={"id": "daily-report", "params": {}})
        res = self.answer(env, job)
        self.assertEqual(res["status"], "failed")
        self.assertIn("Where is required", res["text"])
        job = env.phone.control("workflow.run", workflow={"id": "nope-nope", "params": {}})
        self.assertEqual(self.answer(env, job)["status"], "failed")
        self.assertEqual(env.model.calls, [])

    def test_workflow_run_renders_the_prompt_and_runs_with_its_grants(self):
        env = self.make([call("web_search", query="q"), FINAL("report ready")])
        env.workflows.save(FLOW)
        job = env.phone.control("workflow.run", workflow={"id": "daily-report", "params": {"where": "HQ"}})
        req = self.approve_next(env, job)
        self.assertEqual((req["type"], req["grants"][0]["why"]), ("workflow_start", "Look things up"))
        self.assertEqual(self.answer(env, job), {"status": "done", "text": "report ready"})
        task = env.rt.engine.list()[0]
        self.assertEqual(task["task"], "Make the report for HQ.")

    def test_a_declined_workflow_start_never_starts_the_task(self):
        env = self.make()
        env.workflows.save(FLOW)
        job = env.phone.control("workflow.run", workflow={"id": "daily-report"})
        self.approve_next(env, job, "deny")
        self.assertEqual(self.answer(env, job)["status"], "cancelled")
        self.assertEqual(env.model.calls, [])

    def test_a_local_mode_job_overrides_the_workflows_mode(self):
        env = self.make([FINAL("ok")])
        env.workflows.save({**FLOW, "mode": "auto"})
        job = env.phone.send_job("workflow.run", op="workflow.run", mode="local",
                                 workflow={"id": "daily-report", "params": {}})
        self.approve_next(env, job)
        self.answer(env, job)
        self.assertEqual(env.rt.engine.list()[0]["mode"], "local")

    def test_snapshot_shape(self):
        env = self.make([call("file_controller", action="delete", path="C:/x"), FINAL("x")])
        waiting = env.phone.send_job("delete it")
        wait_for(lambda: env.phone.approval_request(waiting))
        job = env.phone.control("snapshot")
        res = self.answer(env, job)
        data = res["data"]
        self.assertEqual(res["status"], "done")
        self.assertEqual(set(data), {"version", "paused", "voice", "models", "pending", "jobs"})
        self.assertIs(data["paused"], False)
        self.assertEqual(set(data["voice"]), {"enabled", "engine"})
        self.assertEqual(set(data["models"]), {"cloud", "local", "copilot"})
        self.assertEqual(len(data["pending"]), 1)
        self.assertEqual(set(data["pending"][0]), {"jobId", "approvalId", "type", "risk", "summary", "expiresAt"})
        self.assertEqual(data["pending"][0]["jobId"], waiting)
        by_id = {j["jobId"]: j for j in data["jobs"]}
        self.assertEqual(by_id[waiting]["state"], "awaiting_approval")
        self.assertEqual(by_id[waiting]["title"], "delete it")
        self.assertIn("startedAt", by_id[waiting])
        self.assertLessEqual(len(json.dumps(data)), 16 * 1024)
        env.rt.handle({"op": "cancel", "jobId": waiting})

    def test_data_is_kept_under_16_kb(self):
        env = self.make()
        for i in range(30):
            env.workflows.save({**FLOW, "id": f"flow-{i:02d}", "prompt": "x" * 3000})
        res = self.answer(env, env.phone.control("workflow.list"))
        self.assertLessEqual(len(json.dumps(res["data"])), 16 * 1024)
        self.assertTrue(res["data"]["workflows"])


class ControlSecurityTests(ControlBase):
    def test_unknown_op_is_rejected(self):
        env = self.make()
        for op in ("explode", "RUN", "", 5, ["run"], {"op": "run"}):
            job = env.phone.send_job("hello", op=op)
            ack = env.phone.messages("ack", job)[0]
            self.assertEqual((ack["accepted"], ack["errorCode"]), (False, "bad_request"), op)
            self.assertIsNone(env.store.get(job))
        self.assertEqual(env.model.calls, [])

    def test_text_is_still_validated_for_every_op(self):
        env = self.make()
        for text in ("", "   ", "x" * 4001):
            job = env.phone.send_job(text, op="snapshot")
            self.assertFalse(env.phone.messages("ack", job)[0]["accepted"])
        job = env.phone.send_job("x" * 4000, op="snapshot")
        self.assertTrue(env.phone.messages("ack", job)[0]["accepted"])

    def test_control_op_replay_and_stale_and_bad_key(self):
        env = self.make()
        job = env.phone.control("snapshot")
        self.answer(env, job)
        env.phone.send_job("snapshot", op="snapshot", job_id=job)                  # the same id again
        time.sleep(0.3)
        self.assertTrue(all(a["accepted"] for a in env.phone.messages("ack", job)))
        self.assertEqual(len([k for k, _ in env.phone.events(job) if k == "result"]), 1)
        stale = env.phone.control("snapshot", ts=int(time.time() * 1000) - 3_600_000)
        self.assertFalse(env.phone.messages("ack", stale)[0]["accepted"])
        forged = env.phone.control("pause", key=crypto.new_master_key())
        self.assertEqual(env.phone.messages("ack", forged)[0]["errorCode"], "bad_auth")
        self.assertFalse(env.rt.paused)
        gone = env.phone.control("pause", device_id=crypto.new_id())
        self.assertEqual(env.phone.messages("ack", gone)[0]["errorCode"], "unknown_device")
        self.assertFalse(env.rt.paused)

    def test_a_revoked_device_cannot_pause(self):
        env = self.make()
        env.devices.revoke(env.phone.device.id)
        job = env.phone.control("pause")
        self.assertEqual(env.phone.messages("ack", job)[0]["errorCode"], "unknown_device")
        self.assertFalse(env.rt.paused)

    def test_a_control_op_does_not_use_up_the_job_limit(self):
        env = self.make()
        for i in range(8):
            env.store.register(crypto.new_id(), None, "local", title=f"busy {i}")
        self.assertFalse(env.phone.messages("ack", env.phone.send_job("one more"))[0]["accepted"])
        job = env.phone.control("snapshot")
        self.assertTrue(env.phone.messages("ack", job)[0]["accepted"])


class PauseTests(ControlBase):
    def test_pause_holds_new_jobs_until_resume(self):
        env = self.make([FINAL("ran after resume")])
        res = self.answer(env, env.phone.control("pause"))
        self.assertEqual((res["status"], res["data"]), ("done", {"paused": True}))
        job = env.phone.send_job("do a thing")
        time.sleep(1.5)
        self.assertEqual(env.model.calls, [])
        self.assertIsNone(env.phone.result(job))
        self.assertIn("held", [e["kind"] for e in env.store.audit_log(job)])
        texts = [b["text"] for k, b in env.phone.events(job) if k == "progress"]
        self.assertTrue(any("paused" in t for t in texts))
        snap = self.answer(env, env.phone.control("snapshot"))["data"]
        self.assertIs(snap["paused"], True)
        res = self.answer(env, env.phone.control("resume"))
        self.assertEqual(res["data"], {"paused": False})
        self.assertEqual(self.answer(env, job)["text"], "ran after resume")

    def test_cancelling_a_held_job(self):
        env = self.make()
        env.rt.set_paused(True)
        job = env.phone.send_job("later")
        env.rt.handle({"op": "cancel", "jobId": job})
        self.assertEqual(self.answer(env, job)["status"], "cancelled")
        env.rt.set_paused(False)
        time.sleep(0.5)
        self.assertEqual(env.model.calls, [])

    def test_held_jobs_survive_a_bridge_reconnect(self):
        env = self.make([FINAL("fine")])
        env.rt.set_paused(True)
        job = env.phone.send_job("later")
        env.rt.handle({"op": "hello"})
        self.assertIsNone(env.phone.result(job))
        env.rt.set_paused(False)
        self.assertEqual(self.answer(env, job)["text"], "fine")

    def test_while_paused_only_reads_run_in_a_running_job(self):
        box = {}

        def search(p):
            box["rt"].set_paused(True)                     # the user pauses while the job is running
            return outcome.done("web_search", answer="42")
        env = self.make([call("web_search", query="one"), call("web_search", query="two"),
                         call("open_app", app_name="notepad"), call("file_controller", action="delete", path="C:/x"),
                         call("request_user_action", message="sign in"), FINAL("paused, stopped")],
                        handlers={"web_search": search, "file_controller": DELETE, "open_app": OPEN})
        box["rt"] = env.rt
        job = env.phone.send_job("do things")
        self.assertEqual(self.answer(env, job)["text"], "paused, stopped")
        self.assertEqual([c[0] for c in env.actions.calls], ["web_search", "web_search"])   # reads still run
        self.assertEqual(env.rt.gate.pending(), [])
        self.assertIsNone(env.phone.approval_request(job))
        self.assertGreaterEqual(str(env.store.audit_log(job)).count("(paused)"), 3)

    def test_pausing_while_a_question_is_open_blocks_the_action_after_approval(self):
        env = self.make([call("open_app", app_name="notepad"), FINAL("stopped")])
        job = env.phone.send_job("open it")
        req = wait_for(lambda: env.phone.approval_request(job))
        env.rt.set_paused(True)
        env.phone.respond(job, req["approvalId"], "approve")
        self.answer(env, job)
        self.assertEqual(env.actions.calls, [])

    def test_the_flag_survives_a_restart(self):
        env = self.make()
        env.rt.set_paused(True)
        self.assertEqual(env.store.get_meta("paused"), "1")
        again = Runtime(lambda m: None, devices=env.devices, store=env.store,
                        router=Router(ScriptedModel([])), actions=env.actions, log=lambda *_: None)
        self.addCleanup(lambda: again.engine.shutdown())
        self.assertTrue(again.paused)
        env.rt.set_paused(False)
        self.assertEqual(env.store.get_meta("paused"), "0")
        fresh = Runtime(lambda m: None, devices=env.devices, store=env.store,
                        router=Router(ScriptedModel([])), actions=env.actions, log=lambda *_: None)
        self.addCleanup(lambda: fresh.engine.shutdown())
        self.assertFalse(fresh.paused)

    def test_pause_is_audited_and_spoken(self):
        spoken = []
        env = self.make(speak=lambda text, prio="normal": spoken.append((text, prio)))
        env.rt.set_paused(True)
        env.rt.set_paused(True)                              # no change: no second announcement
        env.rt.set_paused(False)
        self.assertEqual(spoken, [("Paused", "normal"), ("Resumed", "normal")])
        self.assertEqual([e["kind"] for e in env.store.audit_log("")], ["resumed", "paused"])


class PythonApiTests(ControlBase):
    def test_subscribe_fans_out_and_a_raising_subscriber_breaks_nothing(self):
        env = self.make([call("open_app", app_name="notepad"), FINAL("done it")])
        seen, boom = [], []

        def bad(event):
            boom.append(event["type"])
            raise RuntimeError("subscriber bug")
        env.rt.subscribe(bad)
        unsubscribe_good = env.rt.subscribe(seen.append)
        job = env.phone.send_job("open notepad")
        req = wait_for(lambda: env.phone.approval_request(job))
        env.phone.respond(job, req["approvalId"], "approve")
        self.assertEqual(self.answer(env, job)["status"], "done")
        wait_for(lambda: any(e["type"] == "job" and e["state"] == "done" for e in seen))
        types = {e["type"] for e in seen}
        self.assertTrue({"job", "progress", "approval", "audit"} <= types, types)
        self.assertEqual({e["action"] for e in seen if e["type"] == "approval"}, {"open", "closed"})
        opened = next(e for e in seen if e["type"] == "approval" and e["action"] == "open")["approval"]
        self.assertEqual((opened["jobId"], opened["approvalId"], opened["type"], opened["scopes"]),
                         (job, req["approvalId"], "approve", ["once", "job"]))
        closed = next(e for e in seen if e["type"] == "approval" and e["action"] == "closed")["approval"]
        self.assertEqual((closed["decision"], closed["scope"]), ("approved", "once"))
        last = [e for e in seen if e["type"] == "job"][-1]
        self.assertEqual((last["state"], last["result"]), ("done", "done it"))
        self.assertEqual(len(boom), len(seen))               # the bad one still got everything
        unsubscribe_good()
        count = len(seen)
        env.rt.set_paused(True)
        self.assertEqual(len(seen), count)
        self.assertIn("status", boom)

    def test_resolve_local_uses_the_same_gate_and_scopes(self):
        env = self.make([call("open_app", app_name="a"), call("open_app", app_name="b"), FINAL("ok")])
        opened = []
        env.rt.subscribe(lambda e: opened.append(e["approval"]) if e["type"] == "approval" and e["action"] == "open" else None)
        job = env.phone.send_job("open two")
        wait_for(lambda: opened)
        self.assertEqual(env.rt.resolve_local("nonexistent0000000000", "approve"), "unknown")
        self.assertEqual(env.rt.resolve_local(opened[0]["approvalId"], "maybe"), "invalid")
        self.assertEqual(env.rt.resolve_local(opened[0]["approvalId"], "approve", "job"), "ok")
        self.assertEqual(env.rt.resolve_local(opened[0]["approvalId"], "approve"), "unknown")   # single use
        self.assertEqual(self.answer(env, job)["status"], "done")
        self.assertEqual(len(opened), 1)                                 # the 2nd write was covered by the scope
        self.assertIn("at the laptop", str(env.store.audit_log(job)))

    def test_resolve_local_deny(self):
        env = self.make([call("file_controller", action="delete", path="C:/x"), FINAL("not deleted")])
        opened = []
        env.rt.subscribe(lambda e: opened.append(e["approval"]) if e["type"] == "approval" and e["action"] == "open" else None)
        job = env.phone.send_job("delete")
        wait_for(lambda: opened)
        self.assertEqual(env.rt.resolve_local(opened[0]["approvalId"], "deny"), "ok")
        self.answer(env, job)
        self.assertEqual(env.actions.calls, [])

    def test_cancel_job(self):
        env = self.make([call("file_controller", action="delete", path="C:/x"), FINAL("unused")])
        job = env.phone.send_job("delete")
        wait_for(lambda: env.phone.approval_request(job))
        self.assertTrue(env.rt.cancel_job(job))
        self.assertEqual(self.answer(env, job)["status"], "cancelled")
        self.assertFalse(env.rt.cancel_job(job))
        self.assertFalse(env.rt.cancel_job("nothing000000000000000"))

    def test_run_workflow_local_and_snapshot(self):
        env = self.make([call("web_search", query="q"), FINAL("report ready")])
        env.workflows.save(FLOW)
        opened, events = [], []
        env.rt.subscribe(events.append)
        env.rt.subscribe(lambda e: opened.append(e["approval"]) if e["type"] == "approval" and e["action"] == "open" else None)
        job = env.rt.run_workflow_local("daily-report", {"where": "the lab"})
        wait_for(lambda: opened)
        self.assertEqual((opened[0]["jobId"], opened[0]["type"], opened[0]["grants"][0]["tool"]),
                         (job, "workflow_start", "web_search"))
        snap = env.rt.snapshot()
        self.assertEqual(set(snap), {"status", "jobs", "approvals", "devices", "workflows", "voice", "models"})
        self.assertEqual(set(snap["status"]), {"state", "paused", "bridge_connected", "version"})
        self.assertEqual(snap["approvals"][0]["approvalId"], opened[0]["approvalId"])
        self.assertEqual([w["id"] for w in snap["workflows"]], ["daily-report"])
        self.assertEqual([d["id"] for d in snap["devices"]], [env.phone.device.id])
        self.assertNotIn("key", snap["devices"][0])
        self.assertEqual(env.rt.resolve_local(opened[0]["approvalId"], "approve"), "ok")
        final = wait_for(lambda: next((e for e in events if e["type"] == "job" and e["jobId"] == job
                                       and e["state"] == "done"), None))
        self.assertEqual((final["result"], final["origin"]), ("report ready", "local"))
        self.assertEqual(env.rt.engine.list()[0]["task"], "Make the report for the lab.")
        jobs = env.rt.snapshot()["jobs"]
        self.assertEqual((jobs[0]["jobId"], jobs[0]["state"], jobs[0]["title"]), (job, "done", "Daily report"))
        self.assertIn("finishedAt", jobs[0])
        self.assertEqual(env.phone.messages("event"), [])                  # a local job never reaches the phone

    def test_run_workflow_local_rejects_bad_input(self):
        env = self.make()
        env.workflows.save(FLOW)
        with self.assertRaises(ValueError):
            env.rt.run_workflow_local("no-such-flow", {})
        env.workflows.save({**FLOW, "id": "needs-one",
                            "params": [{"key": "where", "label": "Where", "type": "text", "required": True}]})
        with self.assertRaises(ValueError):
            env.rt.run_workflow_local("needs-one", {})

    def test_audit_api_and_bridge_status(self):
        env = self.make([FINAL("hi")])
        job = env.phone.send_job("hello")
        self.answer(env, job)
        self.assertIn("accepted", [e["kind"] for e in env.rt.audit(job)])
        self.assertLessEqual(len(env.rt.audit(limit=2)), 2)
        events = []
        env.rt.subscribe(events.append)
        env.rt.handle({"op": "hello"})
        env.rt.set_bridge_connected(False)
        self.assertEqual([(e["bridge_connected"]) for e in events if e["type"] == "status"], [True, False])
        self.assertIs(env.rt.snapshot()["status"]["bridge_connected"], False)


class SpeakTests(ControlBase):
    def test_speaks_approvals_urgently_and_results_normally_but_never_the_details(self):
        spoken = []
        env = self.make([call("file_controller", action="delete", path="C:/tmp/old.txt", note="SECRET-DETAIL-XYZ"),
                         FINAL("Deleted old.txt. " + "More text. " * 60)],
                        speak=lambda text, prio: spoken.append((text, prio)))
        job = env.phone.send_job("delete old.txt")
        req = wait_for(lambda: env.phone.approval_request(job))
        self.assertIn("SECRET-DETAIL-XYZ", req["details"])
        env.phone.respond(job, req["approvalId"], "approve")
        self.answer(env, job)
        urgent = [t for t, p in spoken if p == "urgent"]
        normal = [t for t, p in spoken if p == "normal"]
        self.assertEqual(len(urgent), 1)
        self.assertTrue(urgent[0].startswith("Approval needed: "))
        self.assertIn("delete", urgent[0])
        self.assertEqual(len(normal), 1)
        self.assertTrue(normal[0].startswith("Deleted old.txt."))
        self.assertLessEqual(len(normal[0]), 200)
        self.assertNotIn("SECRET-DETAIL-XYZ", " ".join(t for t, _ in spoken))

    def test_handoff_is_spoken_urgently(self):
        spoken = []
        env = self.make([call("request_user_action", message="Sign in to the ticket site"), FINAL("ok")],
                        speak=lambda text, prio: spoken.append((text, prio)))
        job = env.phone.send_job("tickets")
        self.approve_next(env, job)
        self.answer(env, job)
        self.assertIn(("Action needed: Sign in to the ticket site", "urgent"), spoken)

    def test_empty_results_are_not_spoken_and_control_ops_are_silent(self):
        spoken = []
        env = self.make(speak=lambda text, prio: spoken.append((text, prio)))
        env.rt._register("job" + "0" * 19, None, "local", "t")
        env.rt._finish("job" + "0" * 19, "done", "   ")
        self.answer(env, env.phone.control("snapshot"))
        self.answer(env, env.phone.control("workflow.list"))
        self.assertEqual(spoken, [])

    def test_a_broken_speaker_never_breaks_a_job(self):
        def broken(text, prio):
            raise RuntimeError("no audio device")
        env = self.make([call("open_app", app_name="x"), FINAL("fine")], speak=broken)
        job = env.phone.send_job("open x")
        self.approve_next(env, job)
        self.assertEqual(self.answer(env, job)["text"], "fine")


if __name__ == "__main__":
    unittest.main()
