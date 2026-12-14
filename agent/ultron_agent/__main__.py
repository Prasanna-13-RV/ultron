"""python -m ultron_agent <command>

    config [--office ID] [--pwa-url URL]   remember where the phone site lives
    pair [--label NAME]                    print a QR code that pairs a phone (valid 10 minutes)
    devices                                list paired phones
    revoke DEVICE_ID                       forget a phone; its commands are refused from then on
    run "text" [--local]                   run a task here, approvals asked on this console
    serve                                  connect to the bridge and wait for phone jobs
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
    from ultron_agent import __version__
    from ultron_agent.link import Link
    from ultron_agent.runtime import Runtime

    holder: dict = {}
    link = Link(lambda msg: holder["rt"].handle(msg))
    import os
    rt = Runtime(send=link.send, approval_timeout=float(os.environ.get("ULTRON_APPROVAL_TIMEOUT") or 300))
    holder["rt"] = rt
    print(f"ULTRON core {__version__} listening on 127.0.0.1:{link.port} — start the bridge next.")
    try:
        asyncio.run(link.serve())
    except KeyboardInterrupt:
        pass
    finally:
        rt.shutdown()
    return 0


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
    args = p.parse_args(argv)
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main())
