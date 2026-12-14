"""python -m ultron_agent <command>

    config [--office ID] [--pwa-url URL]   remember where the phone site lives
    pair [--label NAME]                    print a QR code that pairs a phone (valid 10 minutes)
    devices                                list paired phones
    revoke DEVICE_ID                       forget a phone; its commands are refused from then on
    run "text" [--local]                   run a task here, approvals asked on this console
    serve                                  connect to the bridge and wait for phone jobs
    ui                                     print the address of the laptop dashboard (while `serve` runs)
    workflow list                          list workflows (built-in and yours)
    workflow show ID                       print one workflow
    workflow run ID [--param k=v ...] [--local]   run one here, approvals asked on this console
"""
from __future__ import annotations

import argparse
import asyncio
import json
import sys

from ultron_agent import paths
from ultron_agent.devices import DeviceRegistry, pairing_url


def _load_config() -> dict:
    try:
        return json.loads(paths.config_file().read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError):
        return {}


def _cmd_config(args) -> int:
    cfg = _load_config()
    if args.office:
        cfg["office_id"] = args.office
    if args.pwa_url:
        cfg["pwa_url"] = args.pwa_url.rstrip("/")
    paths.config_file().write_text(json.dumps(cfg, indent=2), encoding="utf-8")
    print(json.dumps(cfg, indent=2))
    return 0


def _cmd_pair(args) -> int:
    import os
    import time

    cfg = _load_config()
    office, pwa = cfg.get("office_id"), cfg.get("pwa_url")
    if not office or not pwa:
        print('Set them first:  python -m ultron_agent config --office <officeId> --pwa-url https://<your-pwa-host>')
        return 2
    registry = DeviceRegistry()
    device = registry.create_offer(args.label)
    url = pairing_url(pwa, office, device)
    import qrcode
    qr = qrcode.QRCode(border=2)
    qr.add_data(url)
    qr.make()
    png = paths.home() / "pairing-qr.png"
    qr.make_image().save(png)
    try:
        if hasattr(os, "startfile"):
            os.startfile(png)                       # the console cannot draw a scannable QR; an image can
        print(f"QR code saved to {png} (opened on screen).")
    except OSError:
        print(f"QR code saved to {png}; open it and scan it.")
    print(f"Scan it with the phone camera within 10 minutes. Device: {args.label!r} ({device.id})")
    print("Then send your first command from the app; this window closes the pairing when it arrives.")
    try:
        while time.time() < device.expires:
            current = registry.get(device.id)
            if current and current.status == "active":
                print("Paired.")
                return 0
            time.sleep(2)
        print("The pairing offer expired. Run `pair` again.")
        return 1
    except KeyboardInterrupt:
        return 1
    finally:
        png.unlink(missing_ok=True)                 # it contains the device key


def _cmd_devices(_args) -> int:
    rows = DeviceRegistry().list()
    for d in rows:
        print(f"{d.id}  {d.status:7}  {d.label}")
    if not rows:
        print("no devices paired")
    return 0


def _cmd_revoke(args) -> int:
    ok = DeviceRegistry().revoke(args.device_id)
    print("revoked" if ok else "no such device")
    return 0 if ok else 1


def _cmd_run(args) -> int:
    from ultron_agent.headless import run_local
    status, text = run_local(" ".join(args.text), mode="local" if args.local else "auto")
    print(f"\n[{status}] {text}")
    return 0 if status == "done" else 1


def _cmd_set_key(_args) -> int:
    import getpass

    from memory.config_manager import save_api_keys
    key = getpass.getpass("Paste your Gemini API key (hidden), then press Enter: ").strip()
    if not key:
        print("Nothing entered; no change.")
        return 1
    save_api_keys(key)
    print("Saved to agent\\config\\api_keys.json (git-ignored).")
    return 0


def _cmd_serve(_args) -> int:
    import os

    from ultron_agent import __version__
    from ultron_agent.link import Link
    from ultron_agent.runtime import Runtime

    speaker = None
    try:
        from ultron_agent.voice import Speaker
        speaker = Speaker.from_config()
    except ImportError:
        pass                                          # no voice module: the core is silent
    except Exception as e:
        print(f"Voice is off: {type(e).__name__}: {e}")

    holder: dict = {}
    link = Link(lambda msg: holder["rt"].handle(msg))
    rt = Runtime(send=link.send, approval_timeout=float(os.environ.get("ULTRON_APPROVAL_TIMEOUT") or 300),
                 speak=speaker.say if speaker else None)
    holder["rt"] = rt
    rt.bridge_probe = lambda: link.connected
    link.on_connection = rt.set_bridge_connected
    paths.dashboard_file().unlink(missing_ok=True)    # a stale address from an earlier run must not be shown
    try:
        from ultron_agent.dashboard import attach
        url = attach(link, rt)
        _remember_dashboard(url)
        print(f"Laptop dashboard: {url}")
    except ImportError as e:
        if getattr(e, "name", "") != "ultron_agent.dashboard":
            print(f"Dashboard unavailable: {e}")
    except Exception as e:
        print(f"Dashboard unavailable: {type(e).__name__}: {e}")
    print(f"ULTRON core {__version__} listening on 127.0.0.1:{link.port} — start the bridge next.")
    try:
        asyncio.run(link.serve())
    except KeyboardInterrupt:
        pass
    finally:
        rt.shutdown()
        paths.dashboard_file().unlink(missing_ok=True)
        if speaker is not None:
            try:
                speaker.stop()
            except Exception:
                pass
    return 0


def _remember_dashboard(url: str) -> None:
    """`attach` writes dashboard.json itself; make sure the address is there for `ui` either way."""
    path = paths.dashboard_file()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        data = data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        data = {}
    if data.get("url") != url:
        data["url"] = url
        path.write_text(json.dumps(data), encoding="utf-8")


def _cmd_ui(_args) -> int:
    try:
        data = json.loads(paths.dashboard_file().read_text(encoding="utf-8"))
        url = data.get("url") if isinstance(data, dict) else str(data)
    except (OSError, ValueError):
        url = None
    if not url:
        print("The dashboard is not running. Start `python -m ultron_agent serve` first.")
        return 1
    print(url)
    return 0


def _workflow_store():
    from ultron_agent.operator_tools import tool_names
    from ultron_agent.workflows import WorkflowStore
    return WorkflowStore(known_tools=tool_names)


def _cmd_workflow(args) -> int:
    from ultron_agent.workflows import WorkflowError
    store = _workflow_store()
    if args.action == "list":
        items = store.list()
        for w in items:
            print(f"{w['id']:28} {w['name']}{'  (built-in)' if w.get('builtin') else ''}")
        if not items:
            print("no workflows yet")
        return 0
    wf = store.get(args.id or "")
    if wf is None:
        print(f"no workflow {args.id!r}; `python -m ultron_agent workflow list` shows them")
        return 1
    if args.action == "show":
        print(json.dumps(wf, indent=2, ensure_ascii=False))
        return 0
    params = {}
    for item in args.param or []:
        key, sep, value = item.partition("=")
        if not sep or not key:
            print(f"--param needs key=value, got {item!r}")
            return 2
        params[key.strip()] = value
    try:
        status, text = _run_workflow_console(wf["id"], params, "local" if args.local else wf["mode"])
    except WorkflowError as e:
        print(f"Cannot run it: {e}")
        return 2
    print(f"\n[{status}] {text}")
    return 0 if status == "done" else 1


def _run_workflow_console(workflow_id: str, params: dict, mode: str, ask=input, out=print,
                          timeout: float = 3600.0) -> tuple[str, str]:
    """Runs a workflow here; every approval is asked on this console. Returns (status, text)."""
    import threading
    import time

    from ultron_agent.runtime import Runtime

    rt = Runtime(send=lambda _m: None, log=lambda *_: None)
    done = threading.Event()
    box: dict = {}

    def answer(ap: dict) -> None:
        scopes = ap.get("scopes") or ["once"]
        head = {"workflow_start": "run this workflow", "handoff": "do this on the laptop, then continue"}.get(
            ap["type"], "allow this")
        out(f"\n[{ap['risk'].upper()}] {ap['summary']}\n{ap.get('details') or ''}".rstrip())
        for g in ap.get("grants") or []:
            out(f"  - {g['tool']} [{g['risk']}]: {g.get('why', '')}")
        prompt = f"{head}? [y/N{'/a=yes for this whole task' if 'job' in scopes else ''}] "
        reply = ask(prompt).strip().lower()
        decision = "approve" if reply in ("y", "yes", "a") else "deny"
        rt.resolve_local(ap["approvalId"], decision, "job" if reply == "a" and "job" in scopes else "once")

    def on_event(ev: dict) -> None:
        if ev["type"] == "approval" and ev["action"] == "open":
            threading.Thread(target=answer, args=(ev["approval"],), daemon=True).start()
        elif ev["type"] == "progress" and ev["text"]:
            out(f"  {'->' if ev['kind'] == 'tool' else '-'} {ev['text']}")
        elif ev["type"] == "job" and ev["state"] in ("done", "failed", "cancelled"):
            box["status"], box["text"] = ev["state"], ev.get("result", "")
            done.set()

    rt.subscribe(on_event)
    try:
        rt.run_workflow_local(workflow_id, params, mode)
        deadline = time.time() + timeout
        while not done.wait(0.5):
            if time.time() > deadline:
                return "failed", "timed out"
        return box["status"], box["text"]
    finally:
        rt.shutdown()


def main(argv=None) -> int:
    try:                                          # use the Windows certificate store (office networks that inspect HTTPS)
        import truststore
        truststore.inject_into_ssl()
    except Exception:
        pass
    for stream in (sys.stdout, sys.stderr):      # Windows consoles default to cp1252; never crash on a symbol
        try:
            stream.reconfigure(errors="replace")
        except Exception:
            pass
    p = argparse.ArgumentParser(prog="ultron_agent", description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("config"); c.add_argument("--office"); c.add_argument("--pwa-url"); c.set_defaults(fn=_cmd_config)
    c = sub.add_parser("pair"); c.add_argument("--label", default="My phone"); c.set_defaults(fn=_cmd_pair)
    c = sub.add_parser("devices"); c.set_defaults(fn=_cmd_devices)
    c = sub.add_parser("revoke"); c.add_argument("device_id"); c.set_defaults(fn=_cmd_revoke)
    c = sub.add_parser("run"); c.add_argument("text", nargs="+"); c.add_argument("--local", action="store_true")
    c.set_defaults(fn=_cmd_run)
    c = sub.add_parser("set-key"); c.set_defaults(fn=_cmd_set_key)
    c = sub.add_parser("serve"); c.set_defaults(fn=_cmd_serve)
    c = sub.add_parser("ui"); c.set_defaults(fn=_cmd_ui)
    c = sub.add_parser("workflow")
    c.add_argument("action", choices=["list", "show", "run"])
    c.add_argument("id", nargs="?")
    c.add_argument("--param", action="append", metavar="KEY=VALUE")
    c.add_argument("--local", action="store_true")
    c.set_defaults(fn=_cmd_workflow)
    args = p.parse_args(argv)
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main())
