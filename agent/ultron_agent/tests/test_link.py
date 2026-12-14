import asyncio
import json
import time
import unittest

import websockets

from core import outcome
from ultron_agent import crypto
from ultron_agent.link import Link
from ultron_agent.router import Router, ScriptedModel
from ultron_agent.runtime import Runtime
from ultron_agent.tests.helpers import Env, FakeActions

TOKEN = "t" * 43


class LinkTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.env = Env([], {"web_search": lambda p: outcome.done("web_search", answer="42")})
        holder = {}
        self.link = Link(lambda m: holder["rt"].handle(m), token=TOKEN)
        self.rt = Runtime(self.link.send, devices=self.env.devices, store=self.env.store,
                          router=Router(ScriptedModel([
                              {"text": "Searching", "calls": [{"name": "web_search", "args": {"query": "x"}}]},
                              {"text": "It is 42.", "calls": []}])),
                          actions=FakeActions({"web_search": lambda p: outcome.done("web_search", answer="42")}),
                          log=lambda *_: None)
        holder["rt"] = self.rt
        self.server = asyncio.create_task(self.link.serve())
        self.url = f"ws://127.0.0.1:{self.link.port}/link"
        for _ in range(100):
            try:
                async with websockets.connect(self.url, additional_headers={"Authorization": "Bearer " + TOKEN}):
                    break
            except Exception:
                await asyncio.sleep(0.05)

    async def asyncTearDown(self):
        self.link.stop()
        await asyncio.wait_for(self.server, 5)
        self.rt.shutdown()
        self.env.close()

    async def test_bad_token_and_browser_origin_are_refused(self):
        for headers in ({"Authorization": "Bearer wrong"}, {}, {"Authorization": "Bearer " + TOKEN, "Origin": "https://evil.example"}):
            with self.subTest(headers=headers):
                try:
                    async with websockets.connect(self.url, additional_headers=headers) as ws:
                        await asyncio.wait_for(ws.recv(), 2)
                    self.fail("connection should have been closed")
                except (websockets.exceptions.ConnectionClosed, websockets.exceptions.InvalidStatus):
                    pass

    async def test_job_round_trip_over_the_socket(self):
        device = self.env.phone.device
        async with websockets.connect(self.url, additional_headers={"Authorization": "Bearer " + TOKEN}) as ws:
            await ws.send(json.dumps({"op": "hello", "bridge": "test"}))
            self.assertEqual(json.loads(await asyncio.wait_for(ws.recv(), 5))["op"], "ready")
            job, now = crypto.new_id(), int(time.time() * 1000)
            envelope = crypto.seal(device.key, crypto.C2L, device.id, job, "job", {"text": "q", "ts": now})
            await ws.send(json.dumps({"op": "job", "jobId": job, "deviceId": device.id, "origin": "pwa",
                                      "createdAt": now, "expiresAt": now + 60000, "env": envelope}))
            result = None
            for _ in range(60):
                msg = json.loads(await asyncio.wait_for(ws.recv(), 10))
                if msg["op"] == "event" and msg["kind"] == "result":
                    result = crypto.open_(device.key, crypto.L2C, device.id, job, "event", msg["env"],
                                          ref=str(msg["seq"]))
                    break
            self.assertEqual(result, {"status": "done", "text": "It is 42."})


if __name__ == "__main__":
    unittest.main()
