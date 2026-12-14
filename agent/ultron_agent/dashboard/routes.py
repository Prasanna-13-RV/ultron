"""HTTP surface of the laptop dashboard, mounted under /dash on the core's loopback FastAPI app.

Security model (all enforced here, all covered by tests/test_dashboard.py):
  * every /dash request must carry a Host of 127.0.0.1:<port> or localhost:<port> (DNS rebinding)
    and, when it has an Origin, that Origin must be the same loopback origin;
  * every /dash/api/* request needs the per-start dashboard token as `Authorization: Bearer`
    (a different secret from the bridge link token), compared in constant time;
  * strict CSP and friends on every response, `Cache-Control: no-store` on the API;
  * request bodies are size capped, every field is validated before the runtime is called;
  * static files are served from an allow-listed directory with no path traversal.
"""
from __future__ import annotations

import asyncio
import hmac
import json
import logging
import re
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, Response, StreamingResponse

log = logging.getLogger("ultron.dashboard")

STATIC_DIR = Path(__file__).resolve().parent / "static"
MAX_BODY = 64 * 1024
MAX_EVENT_BYTES = 64 * 1024
QUEUE_MAX = 256
MAX_STREAMS = 8
HEARTBEAT_S = 15.0
POLL_S = 1.0
MAX_PARAMS = 50
MAX_PARAM_VALUE = 4000

CSP = ("default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; "
       "base-uri 'none'; object-src 'none'; form-action 'none'; frame-ancestors 'none'")
SECURITY_HEADERS = {
    "Content-Security-Policy": CSP,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Cross-Origin-Resource-Policy": "same-origin",
}
API_HEADERS = {**SECURITY_HEADERS, "Cache-Control": "no-store"}
STATIC_HEADERS = {**SECURITY_HEADERS, "Cache-Control": "no-cache"}

MIME = {
    ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml", ".json": "application/json", ".png": "image/png",
    ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8",
}

ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
WORKFLOW_RE = re.compile(r"^[a-z0-9-]{3,40}$")
PARAM_KEY_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")


def _err(status: int, message: str) -> HTTPException:
    return HTTPException(status_code=status, detail=message, headers=API_HEADERS)


def _json(data: Any, status: int = 200) -> JSONResponse:
    return JSONResponse(data, status_code=status, headers=API_HEADERS)


def _dumps(data: Any) -> str:
    return json.dumps(data, ensure_ascii=False, default=str, separators=(",", ":"))


async def _read_json(request: Request) -> dict:
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > MAX_BODY:
        raise _err(413, "request too large")
    body = bytearray()
    async for chunk in request.stream():
        body += chunk
        if len(body) > MAX_BODY:
            raise _err(413, "request too large")
    try:
        data = json.loads(bytes(body).decode("utf-8")) if body else {}
    except (ValueError, UnicodeDecodeError):
        raise _err(400, "body must be JSON") from None
    if not isinstance(data, dict):
        raise _err(400, "body must be a JSON object")
    return data


def _speaker_of(runtime) -> Any | None:
    """The voice owner behind runtime.speak (a bound Speaker method), if it can be toggled."""
    for candidate in (getattr(runtime, "speaker", None), getattr(getattr(runtime, "speak", None), "__self__", None)):
        if candidate is not None and callable(getattr(candidate, "set_enabled", None)):
            return candidate
    return None


def _clean_params(definition: Any, raw: Any) -> dict[str, str]:
    if not isinstance(raw, dict):
        raise _err(400, "params must be an object")
    if len(raw) > MAX_PARAMS:
        raise _err(400, "too many params")
    params: dict[str, str] = {}
    for key, value in raw.items():
        if not isinstance(key, str) or not PARAM_KEY_RE.match(key):
            raise _err(400, "invalid parameter name")
        if isinstance(value, bool) or not isinstance(value, (str, int, float)):
            raise _err(400, f"parameter '{key}' must be text or a number")
        text = str(value)
        if len(text) > MAX_PARAM_VALUE:
            raise _err(400, f"parameter '{key}' is too long")
        params[key] = text
    if not isinstance(definition, dict):
        return params
    declared = {p.get("key"): p for p in definition.get("params") or [] if isinstance(p, dict)}
    unknown = [k for k in params if k not in declared]
    if unknown:
        raise _err(400, f"unknown parameter '{unknown[0]}'")
    for key, spec in declared.items():
        label = spec.get("label") or key
        value = params.get(key, "")
        if value == "" and spec.get("default"):
            value = params[key] = str(spec["default"])
        if spec.get("required") and not value.strip():
            raise _err(400, f"'{label}' is required")
        if not value:
            continue
        if spec.get("type") == "number":
            try:
                float(value)
            except ValueError:
                raise _err(400, f"'{label}' must be a number") from None
        elif spec.get("type") == "choice" and spec.get("choices") and value not in spec["choices"]:
            raise _err(400, f"'{label}' must be one of the offered choices")
    return params


def build_router(runtime, port: int, token: str) -> APIRouter:
    hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}
    origins = {f"http://{h}" for h in hosts}
    token_bytes = token.encode("utf-8")
    streams = {"open": 0}

    async def guard(request: Request) -> None:
        if request.headers.get("host", "").lower() not in hosts:
            raise _err(403, "bad host")
        origin = request.headers.get("origin")
        if origin is not None and origin.lower() not in origins:
            raise _err(403, "bad origin")
        if request.headers.get("sec-fetch-site", "same-origin") not in ("same-origin", "none"):
            raise _err(403, "cross-site request refused")

    async def auth(request: Request) -> None:
        supplied = request.headers.get("authorization", "")
        supplied = supplied[7:].strip() if supplied[:7].lower() == "bearer " else ""
        if not hmac.compare_digest(supplied.encode("utf-8", "replace"), token_bytes):
            raise HTTPException(status_code=401, detail="unauthorized",
                                headers={**API_HEADERS, "WWW-Authenticate": "Bearer"})

    router = APIRouter(prefix="/dash", dependencies=[Depends(guard)])
    api = APIRouter(prefix="/api", dependencies=[Depends(auth)])

    # ── JSON API ─────────────────────────────────────────────────────────────
    @api.get("/snapshot")
    async def snapshot():
        try:
            snap = await run_in_threadpool(runtime.snapshot)
        except Exception:
            log.exception("snapshot failed")
            raise _err(500, "snapshot failed") from None
        snap = dict(snap or {})
        snap["workflows"] = [{k: v for k, v in w.items() if k != "prompt"} if isinstance(w, dict) else w
                             for w in snap.get("workflows") or []]
        snap["dashboard"] = {"voice_toggle": _speaker_of(runtime) is not None}
        return _json(snap)

    @api.get("/audit")
    async def audit(request: Request):
        job_id = request.query_params.get("job_id") or None
        if job_id is not None and not ID_RE.match(job_id):
            raise _err(400, "invalid job_id")
        raw_limit = request.query_params.get("limit", "100")
        if not raw_limit.isdigit() or not 1 <= int(raw_limit) <= 500:
            raise _err(400, "limit must be 1..500")
        entries = await run_in_threadpool(runtime.audit, job_id, int(raw_limit))
        return _json({"entries": list(entries or [])})

    @api.post("/devices/{device_id}/revoke")
    async def revoke_device(device_id: str, request: Request):
        from ultron_agent import crypto

        if not crypto.valid_id(device_id):
            raise _err(400, "invalid device id")
        await _read_json(request)
        if not await run_in_threadpool(runtime.devices.revoke, device_id):
            raise _err(404, "device not found")
        return _json({"ok": True})

    @api.get("/connections")
    async def connection_status():
        from ultron_agent import connections
        return _json(await run_in_threadpool(connections.status))

    @api.post("/connections")
    async def select_connection(request: Request):
        from ultron_agent import connections

        body = await _read_json(request)
        engine = body.get("preferred")
        if engine not in connections.ENGINES or set(body) != {"preferred"}:
            raise _err(400, "preferred must be gemini or copilot")
        await run_in_threadpool(connections.update, preferred=engine, enabled={engine: True}, fallback=False)
        return _json(await run_in_threadpool(connections.status))

    @api.post("/connections/{engine}/test")
    async def test_connection(engine: str, request: Request):
        from ultron_agent import connections

        if engine not in connections.ENGINES:
            raise _err(404, "unknown engine")
        await _read_json(request)
        return _json(await run_in_threadpool(connections.test, engine))

    @api.post("/approvals/{approval_id}")
    async def approval(approval_id: str, request: Request):
        if not ID_RE.match(approval_id):
            raise _err(400, "invalid approval id")
        body = await _read_json(request)
        decision, scope = body.get("decision"), body.get("scope", "once")
        if decision not in ("approve", "deny"):
            raise _err(400, "decision must be 'approve' or 'deny'")
        if scope not in ("once", "job"):
            raise _err(400, "scope must be 'once' or 'job'")
        result = await run_in_threadpool(runtime.resolve_local, approval_id, decision, scope)
        if result == "ok":
            return _json({"ok": True, "result": result})
        status = {"unknown": 404, "mismatch": 404, "expired": 410}.get(str(result), 409)
        raise _err(status, f"approval not resolved: {result}")

    @api.post("/jobs/{job_id}/cancel")
    async def cancel(job_id: str, request: Request):
        if not ID_RE.match(job_id):
            raise _err(400, "invalid job id")
        await _read_json(request)
        if not await run_in_threadpool(runtime.cancel_job, job_id):
            raise _err(404, "task not found or already finished")
        return _json({"ok": True})

    @api.post("/workflows/{workflow_id}/run")
    async def run_workflow(workflow_id: str, request: Request):
        if not WORKFLOW_RE.match(workflow_id):
            raise _err(400, "invalid workflow id")
        body = await _read_json(request)
        mode = body.get("mode", "auto")
        if mode not in ("auto", "local"):
            raise _err(400, "mode must be 'auto' or 'local'")
        store = getattr(runtime, "workflows", None)
        definition = None
        if store is not None:
            try:
                definition = await run_in_threadpool(store.get, workflow_id)
            except KeyError:
                definition = None
            if definition is None:
                raise _err(404, "unknown workflow")
        params = _clean_params(definition, body.get("params", {}))
        try:
            job_id = await run_in_threadpool(runtime.run_workflow_local, workflow_id, params, mode)
        except KeyError:
            raise _err(404, "unknown workflow") from None
        except ValueError as exc:
            raise _err(400, str(exc)[:300] or "invalid workflow request") from None
        return _json({"ok": True, "jobId": job_id})

    @api.post("/pause")
    async def pause(request: Request):
        body = await _read_json(request)
        paused = body.get("paused")
        if not isinstance(paused, bool):
            raise _err(400, "paused must be true or false")
        await run_in_threadpool(runtime.set_paused, paused)
        return _json({"ok": True, "paused": paused})

    @api.post("/voice")
    async def voice(request: Request):
        body = await _read_json(request)
        enabled = body.get("enabled")
        if not isinstance(enabled, bool):
            raise _err(400, "enabled must be true or false")
        speaker = _speaker_of(runtime)
        if speaker is None:
            raise _err(501, "voice cannot be toggled from here")
        await run_in_threadpool(speaker.set_enabled, enabled)
        return _json({"ok": True, "enabled": enabled})

    @api.get("/events")
    async def events(request: Request):
        if streams["open"] >= MAX_STREAMS:
            raise _err(429, "too many open streams")
        streams["open"] += 1
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue = asyncio.Queue(maxsize=QUEUE_MAX)
        dropped = {"n": 0}

        def offer(event: dict) -> None:
            try:
                queue.put_nowait(event)
            except asyncio.QueueFull:
                dropped["n"] += 1

        def push(event: dict) -> None:  # called from runtime worker threads
            try:
                loop.call_soon_threadsafe(offer, event)
            except RuntimeError:
                pass

        async def stream():
            unsubscribe = None
            try:
                unsubscribe = runtime.subscribe(push)
                yield b"retry: 3000\n\n"
                yield b'data: {"type":"hello"}\n\n'
                idle = 0.0
                while True:
                    if await request.is_disconnected():
                        break
                    if dropped["n"] and queue.empty():
                        dropped["n"] = 0
                        yield b'data: {"type":"resync"}\n\n'
                        continue
                    try:
                        event = await asyncio.wait_for(queue.get(), POLL_S)
                    except asyncio.TimeoutError:
                        idle += POLL_S
                        if idle >= HEARTBEAT_S:
                            idle = 0.0
                            yield b": ping\n\n"
                        continue
                    idle = 0.0
                    text = _dumps(event)
                    if len(text) > MAX_EVENT_BYTES:
                        text = '{"type":"resync"}'
                    yield f"data: {text}\n\n".encode("utf-8")
            finally:
                streams["open"] -= 1
                if callable(unsubscribe):
                    try:
                        unsubscribe()
                    except Exception:
                        log.exception("unsubscribe failed")

        return StreamingResponse(stream(), media_type="text/event-stream",
                                 headers={**API_HEADERS, "X-Accel-Buffering": "no"})

    @api.api_route("/{rest:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE"], include_in_schema=False)
    async def api_not_found(rest: str):
        raise _err(404, "not found")

    router.include_router(api)

    # ── static files ─────────────────────────────────────────────────────────
    root = STATIC_DIR.resolve()

    def static_file(rel: str) -> Response:
        missing = HTTPException(status_code=404, detail="not found", headers=STATIC_HEADERS)
        if "\x00" in rel or "\\" in rel or ":" in rel or any(p in ("", ".", "..") for p in rel.split("/")):
            raise missing
        target = (root / rel).resolve()
        if not target.is_relative_to(root) or not target.is_file() or target.suffix.lower() not in MIME:
            raise missing
        return Response(target.read_bytes(), media_type=MIME[target.suffix.lower()], headers=STATIC_HEADERS)

    @router.get("")
    async def bare():
        return Response(status_code=307, headers={**STATIC_HEADERS, "Location": "/dash/"})

    @router.get("/")
    async def index():
        return await run_in_threadpool(static_file, "index.html")

    @router.get("/{rel:path}")
    async def static(rel: str):
        return await run_in_threadpool(static_file, rel)

    return router
