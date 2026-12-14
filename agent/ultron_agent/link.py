"""Loopback WebSocket the bridge connects to (protocol §4).

Bound to 127.0.0.1 only, protected by a random token in link.json, and closed to browsers:
a connection that carries an Origin header (i.e. a web page) is refused.
"""
from __future__ import annotations

import asyncio
import hmac
import json
import secrets
import socket
from typing import Callable

import uvicorn
from fastapi import FastAPI, WebSocket, WebSocketDisconnect

from ultron_agent import paths


class Link:
    def __init__(self, handler: Callable[[dict], None], port: int = 0, token: str | None = None):
        self._handler = handler
        self.on_connection: Callable[[bool], None] | None = None   # called when the bridge connects / drops
        self.token = token or secrets.token_urlsafe(32)
        self.port = port or self._free_port()
        self._loop: asyncio.AbstractEventLoop | None = None
        self._ws: WebSocket | None = None
        self._server: uvicorn.Server | None = None
        self.app = self._build()

    @staticmethod
    def _free_port() -> int:
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            return s.getsockname()[1]

    def _build(self) -> FastAPI:
        app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

        @app.websocket("/link")
        async def link(ws: WebSocket):
            supplied = (ws.headers.get("authorization", "").removeprefix("Bearer ").strip()
                        or ws.query_params.get("token", ""))
            if ws.headers.get("origin") or not hmac.compare_digest(supplied, self.token):
                await ws.close(code=4401)
                return
            await ws.accept()
            if self._ws is not None:
                try:
                    await self._ws.close(code=4000)
                except Exception:
                    pass
            self._ws = ws
            self._notify_connection(True)
            try:
                while True:
                    raw = await ws.receive_text()
                    if len(raw) > 200_000:
                        continue
                    try:
                        msg = json.loads(raw)
                    except ValueError:
                        continue
                    if isinstance(msg, dict):
                        await asyncio.to_thread(self._handler, msg)
            except WebSocketDisconnect:
                pass
            finally:
                if self._ws is ws:
                    self._ws = None
                    self._notify_connection(False)

        return app

    def _notify_connection(self, connected: bool) -> None:
        if self.on_connection:
            try:
                self.on_connection(connected)
            except Exception:
                pass

    # ── used by the runtime from any thread ──────────────────────────────────
    def send(self, msg: dict) -> None:
        ws, loop = self._ws, self._loop
        if ws is None or loop is None:
            return
        asyncio.run_coroutine_threadsafe(self._send(ws, msg), loop)

    @staticmethod
    async def _send(ws: WebSocket, msg: dict) -> None:
        try:
            await ws.send_text(json.dumps(msg, ensure_ascii=False))
        except Exception:
            pass

    @property
    def connected(self) -> bool:
        return self._ws is not None

    # ── lifecycle ────────────────────────────────────────────────────────────
    def write_link_file(self) -> None:
        paths.link_file().write_text(json.dumps({"port": self.port, "token": self.token}), encoding="utf-8")

    async def serve(self) -> None:
        self._loop = asyncio.get_running_loop()
        cfg = uvicorn.Config(self.app, host="127.0.0.1", port=self.port, log_level="warning", ws_max_size=1_000_000)
        self._server = uvicorn.Server(cfg)
        self.write_link_file()
        await self._server.serve()

    def stop(self) -> None:
        if self._server:
            self._server.should_exit = True
