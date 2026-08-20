#!/usr/bin/env python3
"""NETRA — on-device developer diagnostics.

    python netra.py serve      start the loopback server, then open Chrome at
                               http://127.0.0.1:8080 on the phone
    python netra.py doctor     check every precondition before you need it
    python netra.py profiles   list the device profile pack
    python netra.py match      match a pattern descriptor from the command line

Standard library only. If `python3` runs, NETRA runs.
"""

from __future__ import annotations

import argparse
import json
import socket
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from server import __version__  # noqa: E402
from server.config import Config  # noqa: E402

GREEN, RED, YELLOW, DIM, RESET = "\033[32m", "\033[31m", "\033[33m", "\033[2m", "\033[0m"


def _supports_colour() -> bool:
    return sys.stdout.isatty()


def _mark(ok: bool | None) -> str:
    symbol = {True: "PASS", False: "FAIL", None: "WARN"}[ok]
    if not _supports_colour():
        return f"[{symbol}]"
    colour = {True: GREEN, False: RED, None: YELLOW}[ok]
    return f"{colour}[{symbol}]{RESET}"


def cmd_serve(args) -> int:
    config = _config_from_args(args)
    from server.app import build_server

    try:
        server = build_server(config)
    except OSError as exc:
        if getattr(exc, "errno", None) in (48, 98):
            print(f"{_mark(False)} port {config.port} is already in use.")
            print(f"      Another NETRA is probably running. Find it: lsof -i :{config.port}")
            return 2
        raise
    except Exception as exc:
        print(f"{_mark(False)} {exc.__class__.__name__}: {exc}")
        return 2

    services = server.services
    info = services.llm.info()
    print()
    print(f"  NETRA {__version__} — the camera as a sensor, not a scanner")
    print(f"  {DIM}{'-' * 58}{RESET}" if _supports_colour() else f"  {'-' * 58}")
    print(f"  serving   http://{config.host}:{config.port}")
    print(f"  profiles  {len(services.profiles.devices)} devices, "
          f"{services.profiles.pattern_count()} patterns "
          f"({services.profiles.backend})")
    if info.available:
        detail = " ".join(x for x in (info.model, info.quantisation, info.parameters) if x)
        print(f"  model     {detail or 'reachable'} at {config.llama_url}")
    else:
        print(f"  model     {YELLOW if _supports_colour() else ''}not reachable"
              f"{RESET if _supports_colour() else ''} at {config.llama_url} "
              f"— the rule engine will answer instead")
    print(f"  handoff   {config.handoff_dir}")
    print()
    print(f"  Open Chrome on the phone at http://127.0.0.1:{config.port}")
    print("  Ctrl-C to stop.")
    print()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n  stopped.")
    finally:
        server.server_close()
    return 0


def cmd_doctor(args) -> int:
    """Every precondition, checked before it can fail in use."""
    config = _config_from_args(args)
    failures = 0
    warnings = 0
    print(f"\n  NETRA doctor — {__version__}\n")

    from server import platform as host

    env = host.environment()
    device = host.device_model()
    print(f"  {_mark(True)} host: {env['kind']}"
          + (f" · {device}" if device else "")
          + f" · {env['machine']}"
          + (f" · Termux {env['termux_version']}" if env["termux_version"] else ""))
    if not env["is_target_platform"]:
        print(f"        {DIM}not Termux — findings here do not transfer to the phone{RESET}"
              if _supports_colour() else
              "        not Termux — findings here do not transfer to the phone")

    version = sys.version_info
    ok = version >= (3, 8)
    print(f"  {_mark(ok)} python {version.major}.{version.minor}.{version.micro}")
    failures += not ok

    # Termux ships without Python at all — `python3: command not found` on a
    # fresh install. Confirmed on a Redmi 13C running HyperOS. sqlite3 comes
    # with it, but is checked separately because history depends on it.
    try:
        import sqlite3  # noqa: F401
        print(f"  {_mark(True)} sqlite3 module present")
    except ImportError:
        print(f"  {_mark(False)} sqlite3 missing — scan history cannot work")
        print("        pkg install python")
        failures += 1

    memory = host.memory()
    total, available = memory["total_mb"], memory["available_mb"]
    if total:
        # A 1.5-3B at Q4_K_M wants roughly 2.1 GB resident, and it has to
        # coexist with Chrome holding a camera stream and a WASM OCR engine.
        enough = (available or 0) >= 2200
        mark = True if enough else None
        print(f"  {_mark(mark)} memory: {available} MB available of {total} MB")
        if not enough:
            print("        under 2.2 GB free — use a 1B model, or close apps")
            warnings += 1
    else:
        print(f"  {_mark(None)} memory: unreadable on this host")
        warnings += 1

    cpu = host.cpu()
    detail = f"{cpu['cores']} cores"
    if cpu.get("performance_cores"):
        detail += f", {cpu['performance_cores']} performance"
    print(f"  {_mark(True)} cpu: {detail}; suggest -t {cpu['suggested_threads']} for llama-server")

    thermal = host.thermal()
    if thermal["hottest_celsius"] is not None:
        hot = thermal["hottest_celsius"]
        mark = True if hot < 45 else None
        print(f"  {_mark(mark)} thermal: {hot} C ({thermal['headroom']}) via {thermal['source']}")
        if mark is None:
            warnings += 1
    else:
        # sysfs thermal is unreadable from the app UID on many Android builds —
        # observed on a Redmi 13C, where every thermal_zone returned nothing.
        print(f"  {_mark(None)} thermal: no readable sensor "
              f"(sysfs blocked and termux-api absent)")
        warnings += 1

    if env["is_target_platform"]:
        if host.wakelock_available():
            print(f"  {_mark(True)} termux-wake-lock available")
        else:
            # The Termux:API *app* being installed is not enough; the CLI
            # package is a separate install and this is where that bites.
            print(f"  {_mark(False)} termux-wake-lock missing — the server will be "
                  f"suspended mid-inference")
            print("        pkg install termux-api  (and install the Termux:API app)")
            failures += 1

        phantom = host.phantom_process_killer()
        if phantom.get("mitigated"):
            print(f"  {_mark(True)} phantom process killer: disabled")
        else:
            print(f"  {_mark(None)} phantom process killer: {phantom.get('state', 'unknown')}")
            print("        Android may kill llama-server silently. From a computer:")
            for line in phantom.get("fix", []):
                print(f"          {line}")
            warnings += 1

    try:
        from server.profiles import ProfilePack, YAML_BACKEND
        pack = ProfilePack.load(config.profiles_dir)
        print(f"  {_mark(True)} profile pack: {len(pack.devices)} devices, "
              f"{pack.pattern_count()} patterns, parser={YAML_BACKEND}")
    except Exception as exc:
        print(f"  {_mark(False)} profile pack: {exc}")
        failures += 1

    web = config.web_dir
    required = ["index.html", "js/app.js", "css/netra.css",
                "vendor/tesseract/tesseract.min.js",
                "vendor/tesseract-core/tesseract-core-simd-lstm.wasm",
                "vendor/tessdata/eng.traineddata.gz"]
    missing = [name for name in required if not (web / name).is_file()]
    if missing:
        print(f"  {_mark(False)} web assets: missing {', '.join(missing)}")
        print(f"        run: scripts/fetch-assets.sh")
        failures += 1
    else:
        size = sum(f.stat().st_size for f in (web / "vendor").rglob("*") if f.is_file())
        print(f"  {_mark(True)} web assets present (vendor bundle {size / 1e6:.1f} MB, offline OCR ready)")

    try:
        probe = socket.socket()
        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        probe.bind((config.host, config.port))
        probe.close()
        print(f"  {_mark(True)} port {config.port} is free on {config.host}")
    except OSError as exc:
        print(f"  {_mark(False)} port {config.port}: {exc}")
        failures += 1

    from server.llm import LlamaClient
    info = LlamaClient(config.llama_url, model_alias=config.model_alias).info()
    if info.available:
        detail = " ".join(x for x in (info.model, info.quantisation, info.parameters) if x)
        print(f"  {_mark(True)} llama-server: {detail or 'up'} (ctx {info.context or '?'})")
    else:
        print(f"  {_mark(None)} llama-server not reachable at {config.llama_url}: {info.detail}")
        print(f"        NETRA still runs — the rule engine answers and says so.")
        warnings += 1

    try:
        config.data_dir.mkdir(parents=True, exist_ok=True)
        from server.history import History
        History(config.db_path).stats()
        print(f"  {_mark(True)} history database at {config.db_path}")
    except Exception as exc:
        print(f"  {_mark(False)} history database: {exc}")
        failures += 1

    try:
        config.handoff_dir.mkdir(parents=True, exist_ok=True)
        probe_file = config.handoff_dir / ".netra-write-test"
        probe_file.write_text("ok")
        probe_file.unlink()
        print(f"  {_mark(True)} handoff folder writable: {config.handoff_dir}")
    except Exception as exc:
        print(f"  {_mark(None)} handoff folder: {exc}")
        warnings += 1

    try:
        from server.qr import encode
        matrix = encode('{"t":"netra","probe":1}', "M")
        print(f"  {_mark(True)} QR fallback encoder ({len(matrix)}x{len(matrix)} modules)")
    except Exception as exc:
        print(f"  {_mark(False)} QR encoder: {exc}")
        failures += 1

    print()
    if failures:
        print(f"  {failures} blocking problem(s).\n")
        return 1
    print(f"  Ready.{f' {warnings} warning(s).' if warnings else ''}")
    print(f"  Start it: python netra.py serve\n")
    return 0


def cmd_profiles(args) -> int:
    from server.profiles import ProfilePack
    pack = ProfilePack.load(_config_from_args(args).profiles_dir)
    if args.json:
        print(json.dumps(pack.summary(), indent=2))
        return 0
    print()
    for device in pack.devices:
        print(f"  {device['id']}")
        print(f"    {device['name']} — {device.get('vendor', 'unknown vendor')}")
        print(f"    source: {device.get('source', 'unspecified')}")
        for pattern in device["patterns"]:
            spec = pattern["match"]
            bits = [f"{k}={v}" for k, v in spec.items()]
            print(f"      · {pattern['state']:26} {pattern.get('severity', 'info'):9} {' '.join(bits)}")
        print()
    return 0


def cmd_match(args) -> int:
    """Match a descriptor from the shell — the DSP's output, without the camera."""
    from server.profiles import ProfilePack
    pack = ProfilePack.load(_config_from_args(args).profiles_dir)
    try:
        descriptor = json.loads(args.descriptor)
    except ValueError as exc:
        print(f"  descriptor must be JSON: {exc}")
        return 2
    candidates = pack.match(descriptor, args.device)
    if args.json:
        print(json.dumps([c.to_dict() for c in candidates], indent=2))
        return 0
    print()
    for candidate in candidates:
        print(f"  {candidate.score:.3f}  {candidate.verdict:6}  {candidate.device_name}")
        print(f"         {candidate.state} — {candidate.summary}")
    print()
    return 0


def _config_from_args(args) -> Config:
    config = Config.from_env()
    for name in ("host", "port", "llama_url"):
        value = getattr(args, name, None)
        if value:
            setattr(config, name, value)
    if getattr(args, "handoff_dir", None):
        config.handoff_dir = Path(args.handoff_dir).expanduser()
    return config


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="netra", description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--version", action="version", version=f"NETRA {__version__}")
    subparsers = parser.add_subparsers(dest="command")

    def add_common(sub):
        sub.add_argument("--host", default=None, help="bind address (default 127.0.0.1)")
        sub.add_argument("--port", type=int, default=None, help="port (default 8080)")
        sub.add_argument("--llama-url", dest="llama_url", default=None,
                         help="llama-server base URL (loopback only, default http://127.0.0.1:8081)")
        sub.add_argument("--handoff-dir", dest="handoff_dir", default=None,
                         help="folder to export results into (default ~/NETRA-Handoff)")

    serve = subparsers.add_parser("serve", help="run the loopback server")
    add_common(serve)
    serve.set_defaults(func=cmd_serve)

    doctor = subparsers.add_parser("doctor", help="check every precondition")
    add_common(doctor)
    doctor.set_defaults(func=cmd_doctor)

    profiles = subparsers.add_parser("profiles", help="list the device profile pack")
    add_common(profiles)
    profiles.add_argument("--json", action="store_true")
    profiles.set_defaults(func=cmd_profiles)

    match = subparsers.add_parser("match", help="match a pattern descriptor")
    add_common(match)
    match.add_argument("descriptor", help='e.g. \'{"color":"green","kind":"grouped","groups":[3]}\'')
    match.add_argument("--device", default=None, help="restrict to one device id")
    match.add_argument("--json", action="store_true")
    match.set_defaults(func=cmd_match)

    args = parser.parse_args(argv)
    if not getattr(args, "func", None):
        parser.print_help()
        return 0
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
