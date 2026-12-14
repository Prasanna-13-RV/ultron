import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from ultron_agent import copilot_code, risk
from ultron_agent.approvals import ApprovalGate
from ultron_agent.operator_tools import JobContext, OperatorTools
from ultron_agent.tests.helpers import FakeActions


class WorkspaceTests(unittest.TestCase):
    def test_rejects_unsafe_workspaces(self):
        for bad in ("", "relative/path", "C:\\", str(Path.home()), "C:\\does\\not\\exist\\xyz"):
            with self.subTest(bad), self.assertRaises(ValueError):
                copilot_code.check_workspace(bad)

    def test_accepts_a_project_folder(self):
        with tempfile.TemporaryDirectory() as d:
            self.assertEqual(copilot_code.check_workspace(d), Path(d).resolve())


class ArgsTests(unittest.TestCase):
    def test_ask_denies_writes_and_shell(self):
        args = copilot_code.build_args("copilot", "ask", "explain")
        self.assertIn("--deny-tool=write", args)
        self.assertIn("--deny-tool=shell", args)
        self.assertNotIn("--allow-tool=write", args)

    def test_edit_allows_writes_only_inside_the_workspace_and_still_denies_shell_and_secrets(self):
        args = copilot_code.build_args("copilot", "edit", "fix it", workspace="C:\\Users\\me\\proj")
        self.assertIn("--allow-tool=write(C:/Users/me/proj/**)", args)
        self.assertNotIn("--allow-tool=write", args)
        self.assertIn("--deny-tool=shell", args)
        self.assertIn("--deny-tool=write(.env)", args)
        self.assertIn("--no-ask-user", args)
        self.assertNotIn("--allow-all", " ".join(args))


class RunTests(unittest.TestCase):
    def test_edit_reports_exactly_what_changed(self):
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "a.py").write_text("x = 1")
            (Path(d) / "gone.py").write_text("y")

            def fake(args, **kw):
                (Path(d) / "a.py").write_text("x = 2  # changed")
                (Path(d) / "new.py").write_text("n")
                (Path(d) / "gone.py").unlink()
                return SimpleNamespace(returncode=0, stdout="Done.", stderr="")

            out = copilot_code.run("edit", d, "change things", runner=fake)
        self.assertIn("status=done", out)
        self.assertIn("new.py", out)
        self.assertIn("a.py", out)
        self.assertIn("gone.py", out)

    def test_failure_and_timeout_are_not_reported_as_success(self):
        with tempfile.TemporaryDirectory() as d:
            bad = lambda *a, **k: SimpleNamespace(returncode=1, stdout="", stderr="auth required")
            self.assertIn("status=failed", copilot_code.run("ask", d, "q", runner=bad))

            def slow(*a, **k):
                raise subprocess.TimeoutExpired("copilot", 1)
            self.assertIn("status=unverified", copilot_code.run("edit", d, "q", runner=slow))

    def test_bad_action_and_empty_prompt(self):
        self.assertIn("status=failed", copilot_code.run("delete", "C:\\x", "q"))
        self.assertIn("status=failed", copilot_code.run("ask", "C:\\x", "  "))


class RiskAndGateTests(unittest.TestCase):
    def test_ask_needs_approval_and_edit_is_danger(self):
        self.assertEqual(risk.level_for("copilot_code", {"action": "ask"}), "write")
        self.assertEqual(risk.level_for("copilot_code", {"action": "edit"}), "danger")

    def test_local_only_job_never_reaches_copilot(self):
        tools = OperatorTools(JobContext("job00000000000000", "local", "local"), ApprovalGate(lambda a: None),
                              actions=FakeActions({"web_search": lambda p: "ok"}))
        tools.names.append("copilot_code")
        rk = risk.classify("copilot_code", {"action": "ask"})
        out = tools._run("copilot_code", {"action": "ask", "workspace": "C:\\x", "prompt": "q"}, rk)
        self.assertIn("local-only", out)
        self.assertIn("status=failed", out)


if __name__ == "__main__":
    unittest.main()
