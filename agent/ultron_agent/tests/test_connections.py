import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from ultron_agent import connections


class ConnectionDefaultsTests(unittest.TestCase):
    def test_copilot_requires_explicit_opt_in(self):
        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, {"ULTRON_HOME": home}):
            self.assertEqual(connections.order(), ["gemini"])
            connections.update(enabled={"copilot": True})
            self.assertEqual(connections.order(), ["gemini", "copilot"])

    def test_invalid_configuration_is_not_overwritten(self):
        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, {"ULTRON_HOME": home}):
            config = Path(home) / "agent.json"
            config.write_text("{broken", encoding="utf-8")
            with self.assertRaises(ValueError):
                connections.update(preferred="gemini")
            self.assertEqual(config.read_text(encoding="utf-8"), "{broken")


if __name__ == "__main__":
    unittest.main()
