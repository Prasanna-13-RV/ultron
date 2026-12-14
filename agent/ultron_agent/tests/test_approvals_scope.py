import threading
import time
import unittest

from core import outcome
from ultron_agent import approvals, crypto, risk
from ultron_agent.tests.helpers import Env, wait_for

OPEN = lambda p: outcome.done("open_app", app=p.get("app_name", ""))
DELETE = lambda p: outcome.done("file_controller", did=p.get("action", ""), path=p.get("path", ""))
SEARCH = lambda p: outcome.done("web_search", answer="42")
HANDLERS = {"web_search": SEARCH, "file_controller": DELETE, "open_app": OPEN}

FINAL = lambda text: {"text": text, "calls": []}
call = lambda name, **args: {"text": "", "calls": [{"name": name, "args": args}]}
WRITE_CALL = lambda app: call("open_app", app_name=app)
DANGER_CALL = lambda path: call("file_controller", action="delete", path=path)


def requests_of(env, job):
    return [b for k, b in env.phone.events(job) if k == "approval_request"]


class GateScopeTests(unittest.TestCase):
    def setUp(self):
        self.announced = []
        self.gate = approvals.ApprovalGate(self.announced.append, timeout=5)

    def ask(self, level="write", tool="open_app", job="job00000000000000", **kw):
        box, before = {}, len(self.announced)
        rk = risk.Risk(level, "summary", "details")
        t = threading.Thread(target=lambda: box.update(d=self.gate.request(job, tool, rk, **kw)))
        t.start()
        wait_for(lambda: len(self.announced) > before)
        return t, box, self.announced[-1]

    def answer(self, ap, approve=True, scope="once"):
        self.assertEqual(self.gate.resolve(ap.id, ap.job_id, approve, scope), "ok")

    def test_write_approval_offers_job_scope_and_records_a_grant(self):
        t, box, ap = self.ask()
        self.assertEqual((ap.type, ap.scopes), ("approve", ["once", "job"]))
        self.answer(ap, scope="job")
        t.join(3)
        self.assertEqual(box["d"], approvals.APPROVED)
        self.assertEqual(self.gate.granted("job00000000000000", "reminder", "", "write"), "job scope")
        self.assertIsNone(self.gate.granted("job00000000000000", "file_controller", "delete", "danger"))
        self.assertIsNone(self.gate.granted("other0000000000000", "reminder", "", "write"))

    def test_once_records_nothing(self):
        t, _box, ap = self.ask()
        self.answer(ap, scope="once")
        t.join(3)
        self.assertIsNone(self.gate.granted("job00000000000000", "open_app", "", "write"))

    def test_a_denied_job_scope_grants_nothing(self):
        t, box, ap = self.ask()
        self.answer(ap, approve=False, scope="job")
        t.join(3)
        self.assertEqual(box["d"], approvals.DENIED)
        self.assertIsNone(self.gate.granted("job00000000000000", "open_app", "", "write"))

    def test_danger_never_offers_job_scope_and_the_scope_is_ignored(self):
        t, _box, ap = self.ask("danger", "file_controller")
        self.assertEqual(ap.scopes, ["once"])
        self.answer(ap, scope="job")
        t.join(3)
        self.assertIsNone(self.gate.granted("job00000000000000", "open_app", "", "write"))
        self.assertIsNone(self.gate.granted("job00000000000000", "file_controller", "delete", "danger"))

    def test_handoff_is_never_scoped(self):
        t, _box, ap = self.ask(tool="request_user_action", type="handoff")
        self.assertEqual((ap.type, ap.scopes), ("handoff", ["once"]))
        self.answer(ap, scope="job")
        t.join(3)
        self.assertIsNone(self.gate.granted("job00000000000000", "open_app", "", "write"))

    def test_scope_ignored_when_the_caller_did_not_offer_it(self):
        t, _box, ap = self.ask(scopes=["once"])
        self.assertEqual(ap.scopes, ["once"])
        self.answer(ap, scope="job")
        t.join(3)
        self.assertIsNone(self.gate.granted("job00000000000000", "open_app", "", "write"))

    def test_workflow_grants_cover_exactly_what_is_listed(self):
        grants = [{"tool": "file_controller", "actions": ["delete"], "risk": "danger", "why": "tidy"},
                  {"tool": "open_app", "risk": "write"}]
        t, _box, ap = self.ask("write", "workflow", type="workflow_start", grants=grants)
        self.assertEqual((ap.type, ap.scopes), ("workflow_start", ["once"]))
        self.assertEqual(ap.grants[0]["why"], "tidy")
        self.answer(ap)
        t.join(3)
        job, g = "job00000000000000", self.gate.granted
        self.assertEqual(g(job, "file_controller", "delete", "danger"), "workflow grant")
        self.assertIsNone(g(job, "file_controller", "move", "write"))         # action not listed
        self.assertIsNone(g(job, "file_controller", "", "danger"))
        self.assertIsNone(g(job, "send_message", "", "danger"))               # tool not listed
        self.assertEqual(g(job, "open_app", "", "write"), "workflow grant")
        self.assertIsNone(g(job, "open_app", "", "danger"))                   # a write grant never covers danger
        self.assertIsNone(g("other0000000000000", "file_controller", "delete", "danger"))
        self.gate.end_job(job)
        self.assertIsNone(g(job, "open_app", "", "write"))

    def test_a_denied_workflow_start_grants_nothing(self):
        t, _box, ap = self.ask("write", "workflow", type="workflow_start",
                               grants=[{"tool": "open_app", "risk": "write"}])
        self.answer(ap, approve=False)
        t.join(3)
        self.assertIsNone(self.gate.granted("job00000000000000", "open_app", "", "write"))

    def test_handoff_approve_deny_and_timeout(self):
        t, box, ap = self.ask(tool="request_user_action", type="handoff")
        self.answer(ap)
        t.join(3)
        self.assertEqual(box["d"], approvals.APPROVED)
        t, box, ap = self.ask(tool="request_user_action", type="handoff")
        self.answer(ap, approve=False)
        t.join(3)
        self.assertEqual(box["d"], approvals.DENIED)
        quick = approvals.ApprovalGate(lambda a: None, timeout=0.5)
        self.assertEqual(quick.request("job00000000000000", "request_user_action",
                                       risk.Risk("write", "x", ""), type="handoff"), approvals.EXPIRED)


class RuntimeScopeTests(unittest.TestCase):
    def make(self, replies, timeout=30.0):
        env = Env(replies, HANDLERS, approval_timeout=timeout)
        self.addCleanup(env.close)
        return env

    def test_job_scope_auto_approves_later_writes_but_danger_still_asks(self):
        env = self.make([WRITE_CALL("notepad"), WRITE_CALL("calc"), DANGER_CALL("C:/tmp/a.txt"), FINAL("all done")])
        job = env.phone.send_job("tidy up")
        first = wait_for(lambda: env.phone.approval_request(job))
        self.assertEqual((first["type"], first["scopes"], first["risk"]), ("approve", ["once", "job"], "write"))
        self.assertNotIn("grants", first)
        env.phone.respond(job, first["approvalId"], "approve", scope="job")
        danger = wait_for(lambda: len(requests_of(env, job)) == 2 and requests_of(env, job)[1])
        self.assertEqual((danger["risk"], danger["scopes"]), ("danger", ["once"]))
        self.assertEqual([c[0] for c in env.actions.calls], ["open_app", "open_app"])   # the 2nd write was not asked
        env.phone.respond(job, danger["approvalId"], "approve", scope="job")             # scope ignored for danger
        self.assertEqual(wait_for(lambda: env.phone.result(job)), {"status": "done", "text": "all done"})
        self.assertEqual(len(requests_of(env, job)), 2)
        audit = " | ".join(e["detail"] for e in env.store.audit_log(job))
        self.assertIn("auto-approved (job scope) write", audit)

    def test_once_scope_asks_every_time(self):
        env = self.make([WRITE_CALL("notepad"), WRITE_CALL("calc"), FINAL("ok")])
        job = env.phone.send_job("open two things")
        for n in (1, 2):
            req = wait_for(lambda: len(requests_of(env, job)) == n and requests_of(env, job)[n - 1])
            env.phone.respond(job, req["approvalId"], "approve")
        wait_for(lambda: env.phone.result(job))
        self.assertEqual(len(requests_of(env, job)), 2)

    def test_the_grant_dies_with_the_job(self):
        env = self.make([WRITE_CALL("notepad"), FINAL("one"), WRITE_CALL("calc"), FINAL("two")])
        first = env.phone.send_job("one")
        req = wait_for(lambda: env.phone.approval_request(first))
        env.phone.respond(first, req["approvalId"], "approve", scope="job")
        wait_for(lambda: env.phone.result(first))
        second = env.phone.send_job("two")
        self.assertIsNotNone(wait_for(lambda: env.phone.approval_request(second)))   # asked again

    def test_request_user_action_confirmed(self):
        env = self.make([call("request_user_action", message="Sign in to the ticket site"), FINAL("signed in, done")])
        job = env.phone.send_job("check the tickets")
        req = wait_for(lambda: env.phone.approval_request(job))
        self.assertEqual((req["type"], req["risk"], req["scopes"], req["summary"], req["tool"]),
                         ("handoff", "write", ["once"], "Sign in to the ticket site", "request_user_action"))
        env.phone.respond(job, req["approvalId"], "approve")
        self.assertEqual(wait_for(lambda: env.phone.result(job))["status"], "done")
        self.assertIn("handoff approved", str(env.store.audit_log(job)))
        self.assertEqual(env.actions.calls, [])

    def test_request_user_action_declined_and_timeout(self):
        env = self.make([call("request_user_action", message="Sign in"), FINAL("could not continue")])
        job = env.phone.send_job("x")
        req = wait_for(lambda: env.phone.approval_request(job))
        env.phone.respond(job, req["approvalId"], "deny")
        wait_for(lambda: env.phone.result(job))
        self.assertIn("handoff denied", str(env.store.audit_log(job)))
        env = self.make([call("request_user_action", message="Sign in"), FINAL("no answer")], timeout=0.6)
        job = env.phone.send_job("x")
        wait_for(lambda: env.phone.result(job))
        self.assertIn("handoff expired", str(env.store.audit_log(job)))

    def test_a_handoff_answered_with_job_scope_does_not_unlock_writes(self):
        env = self.make([call("request_user_action", message="Sign in"), WRITE_CALL("notepad"), FINAL("ok")])
        job = env.phone.send_job("x")
        req = wait_for(lambda: env.phone.approval_request(job))
        env.phone.respond(job, req["approvalId"], "approve", scope="job")
        second = wait_for(lambda: len(requests_of(env, job)) == 2 and requests_of(env, job)[1])
        self.assertEqual(second["tool"], "open_app")                     # still asked
        env.phone.respond(job, second["approvalId"], "deny")
        wait_for(lambda: env.phone.result(job))
        self.assertEqual(env.actions.calls, [])

    def test_request_user_action_is_always_offered_and_refused_from_telegram(self):
        env = self.make([call("request_user_action", message="Sign in"), FINAL("I could not ask.")])
        job = crypto.new_id()
        env.rt.handle({"op": "job", "jobId": job, "origin": "telegram", "chatId": "42", "createdAt": 0,
                       "text": "check the site"})
        wait_for(lambda: env.phone.messages("telegram"))
        self.assertIn("request_user_action", env.model.calls[0]["tools"])
        self.assertEqual(env.phone.messages("event"), [])
        self.assertEqual(env.rt.gate.pending(), [])
        self.assertIn("refused handoff", str(env.store.audit_log(job)))

    def test_a_workflow_start_grant_covers_its_danger_tool_and_nothing_else(self):
        env = self.make([DANGER_CALL("C:/tmp/a.txt"), WRITE_CALL("notepad"), FINAL("finished")])
        env.workflows.save({
            "id": "tidy-up", "name": "Tidy up", "prompt": "Tidy {{where}}", "tools": ["file_controller", "open_app"],
            "params": [{"key": "where", "type": "text", "default": "the desk"}],
            "grants": [{"tool": "file_controller", "actions": ["delete"], "risk": "danger", "why": "Delete old files"}]})
        job = env.phone.control("workflow.run", workflow={"id": "tidy-up", "params": {}})
        start = wait_for(lambda: env.phone.approval_request(job))
        self.assertEqual((start["type"], start["tool"], start["risk"], start["scopes"]),
                         ("workflow_start", "workflow", "danger", ["once"]))
        self.assertEqual(start["grants"], [{"tool": "file_controller", "actions": ["delete"], "risk": "danger",
                                            "why": "Delete old files"}])
        env.phone.respond(job, start["approvalId"], "approve", scope="job")
        second = wait_for(lambda: len(requests_of(env, job)) == 2 and requests_of(env, job)[1])
        self.assertEqual(second["tool"], "open_app")                       # not granted: asks
        self.assertEqual([c[0] for c in env.actions.calls], ["file_controller"])   # the granted delete just ran
        env.phone.respond(job, second["approvalId"], "approve")
        self.assertEqual(wait_for(lambda: env.phone.result(job))["status"], "done")
        self.assertEqual(env.model.calls[0]["tools"], ["file_controller", "open_app", "request_user_action"])
        self.assertIn("auto-approved (workflow grant) danger", str(env.store.audit_log(job)))


if __name__ == "__main__":
    unittest.main()
