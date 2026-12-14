import time
import unittest

from ultron_agent import approvals, risk


class RiskTests(unittest.TestCase):
    def level(self, tool, **args):
        return risk.classify(tool, args).level

    def test_reads_run_without_asking(self):
        self.assertEqual(self.level("web_search", query="x"), "read")
        self.assertEqual(self.level("file_controller", action="list", path="C:/x"), "read")
        self.assertEqual(self.level("browser_control", action="get_text"), "read")

    def test_changes_ask(self):
        for tool, args in [("file_controller", {"action": "move"}), ("open_app", {"app_name": "x"}),
                           ("browser_control", {"action": "click"}), ("reminder", {"message": "x"})]:
            self.assertEqual(self.level(tool, **args), "write", tool)

    def test_dangerous_things_are_marked_danger(self):
        for tool, args in [("file_controller", {"action": "delete"}), ("send_message", {"receiver": "a"}),
                           ("computer_control", {"action": "type"}), ("computer_settings", {"action": "shutdown"}),
                           ("code_helper", {"action": "run"}), ("file_processor", {"action": "run"})]:
            self.assertEqual(self.level(tool, **args), "danger", tool)

    def test_unknown_tools_and_actions_fail_closed(self):
        self.assertEqual(self.level("brand_new_tool"), "write")
        self.assertEqual(self.level("file_controller", action="some_new_action"), "write")
        self.assertEqual(self.level("file_controller"), "write")          # no action at all

    def test_a_read_tool_with_side_effects_is_not_read(self):
        self.assertEqual(self.level("flight_finder", save=True), "write")
        self.assertEqual(self.level("game_updater", action="list", shutdown_when_done=True), "danger")

    def test_details_mask_secrets_and_trim_long_values(self):
        r = risk.classify("send_message", {"receiver": "Sam", "message_text": "x" * 2000, "api_key": "hunter2"})
        self.assertNotIn("hunter2", r.details)
        self.assertLess(len(r.details), 900)
        self.assertIn("send_message", r.summary)


class GateTests(unittest.TestCase):
    def setUp(self):
        self.announced = []
        self.gate = approvals.ApprovalGate(self.announced.append, timeout=0.6)
        self.risk = risk.classify("file_controller", {"action": "delete", "path": "C:/x"})

    def ask_in_thread(self, job="job00000000000000"):
        import threading
        box = {}
        t = threading.Thread(target=lambda: box.update(d=self.gate.request(job, "file_controller", self.risk)))
        t.start()
        for _ in range(100):
            if self.announced:
                break
            time.sleep(0.02)
        return t, box

    def test_approve(self):
        t, box = self.ask_in_thread()
        ap = self.announced[0]
        self.assertEqual(self.gate.resolve(ap.id, ap.job_id, True), "ok")
        t.join(3)
        self.assertEqual(box["d"], approvals.APPROVED)

    def test_deny(self):
        t, box = self.ask_in_thread()
        ap = self.announced[0]
        self.gate.resolve(ap.id, ap.job_id, False)
        t.join(3)
        self.assertEqual(box["d"], approvals.DENIED)

    def test_no_answer_means_denied(self):
        t, box = self.ask_in_thread()
        t.join(5)
        self.assertEqual(box["d"], approvals.EXPIRED)

    def test_answer_is_single_use_and_bound_to_its_job(self):
        t, box = self.ask_in_thread()
        ap = self.announced[0]
        self.assertEqual(self.gate.resolve(ap.id, "otherjob00000000", True), "mismatch")
        self.assertEqual(self.gate.resolve("nonexistent0000000", ap.job_id, True), "unknown")
        self.assertEqual(self.gate.resolve(ap.id, ap.job_id, False), "ok")
        self.assertEqual(self.gate.resolve(ap.id, ap.job_id, True), "unknown")
        t.join(3)
        self.assertEqual(box["d"], approvals.DENIED)

    def test_cancelling_the_job_wakes_the_waiter(self):
        t, box = self.ask_in_thread()
        self.gate.cancel_job(self.announced[0].job_id)
        t.join(3)
        self.assertEqual(box["d"], approvals.CANCELLED)


if __name__ == "__main__":
    unittest.main()
