import unittest
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from core.tasks.brain import NoModel
from ultron_agent import connections, copilot_brain
from ultron_agent.dashboard.routes import build_router
from ultron_agent.router import Router
from ultron_agent.tests.helpers import Env, wait_for


class DashboardConnectionsTests(unittest.TestCase):
    def setUp(self):
        self.env = Env([], {})
        self.addCleanup(self.env.close)
        app = FastAPI()
        app.include_router(build_router(self.env.rt, 60693, "test-token"))
        self.client = TestClient(app, base_url="http://127.0.0.1:60693")
        self.headers = {"Authorization": "Bearer test-token"}

    def test_device_removal_requires_auth_and_rejects_later_phone_jobs(self):
        device_id = self.env.phone.device.id
        url = f"/dash/api/devices/{device_id}/revoke"
        self.assertEqual(self.client.post(url, json={}).status_code, 401)
        self.assertEqual(self.client.post(url, headers={**self.headers, "Origin": "https://evil.test"}, json={}).status_code, 403)
        self.assertIsNotNone(self.env.devices.get(device_id))
        self.assertEqual(self.client.post(url, headers=self.headers, json={}).status_code, 200)
        self.assertIsNone(self.env.devices.get(device_id))
        job = self.env.phone.send_job("hello")
        self.assertEqual(self.env.phone.messages("ack", job)[0]["errorCode"], "unknown_device")
        self.assertEqual(self.client.post(url, headers=self.headers, json={}).status_code, 404)

    def test_selected_model_is_used_by_phone_tasks(self):
        self.env.rt.router = Router()
        self.assertEqual(self.client.post("/dash/api/connections", json={"preferred": "copilot"}).status_code, 401)
        with patch.object(Router, "_engine", return_value={"text": "finished", "calls": []}) as engine:
            for name in ("copilot", "gemini"):
                response = self.client.post("/dash/api/connections", headers=self.headers, json={"preferred": name})
                self.assertEqual(response.status_code, 200)
                self.assertEqual(connections.order(), [name])
                job = self.env.phone.send_job("hello")
                self.assertEqual(wait_for(lambda: self.env.phone.result(job))["status"], "done")
                self.assertEqual(engine.call_args.args[0], name)
        self.assertEqual(self.client.post("/dash/api/connections", headers=self.headers,
                                          json={"preferred": "invalid"}).status_code, 400)

    def test_local_mode_never_uses_cloud_selection(self):
        self.env.rt.router = Router()
        self.client.post("/dash/api/connections", headers=self.headers, json={"preferred": "copilot"})
        with patch("ultron_agent.router.ask_local", return_value={"text": "local", "calls": []}) as local, \
             patch.object(Router, "_engine") as cloud:
            job = self.env.phone.send_job("hello", mode="local")
            self.assertEqual(wait_for(lambda: self.env.phone.result(job))["status"], "done")
            local.assert_called()
            cloud.assert_not_called()


class CopilotReplyTests(unittest.TestCase):
    decls = [{"name": "sample", "parameters": {"type": "OBJECT", "properties": {
        "action": {"type": "STRING"}}, "required": ["action"]}}]

    def test_rejects_malformed_or_unauthorized_calls(self):
        for raw in ('not json', '{"text":"","calls":[{"name":"other","args":{}}]}',
                    '{"text":"","calls":[{"name":[],"args":{}}]}',
                    '{"text":"","calls":[{"name":"sample","args":{"action":1}}]}',
                    '{"text":"","calls":[{"name":"sample","args":{}}]}'):
            with self.subTest(raw=raw), self.assertRaises(NoModel):
                copilot_brain.parse_reply(raw, self.decls)

    def test_accepts_valid_call(self):
        result = copilot_brain.parse_reply('{"text":"","calls":[{"name":"sample","args":{"action":"open"}}]}', self.decls)
        self.assertEqual(result["calls"][0]["args"], {"action": "open"})


if __name__ == "__main__":
    unittest.main()
