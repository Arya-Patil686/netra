"""Outbound-request accounting for the privacy panel.

The browser counts its own `fetch` calls; this counts the server's. There is
exactly one place in this codebase that opens a socket outward — `server/llm.py`
— and it refuses any endpoint that is not loopback before connecting. So the
non-loopback count is not merely observed to be zero, it is zero by
construction, and the panel says so in those words.

NETRA reads error messages and photographs hardware. Both are things people
have good reason not to send anywhere, so "nothing leaves this device" has to
be a property you can check rather than a claim you have to trust.
"""

from __future__ import annotations

import shutil
import subprocess
import threading

_lock = threading.Lock()
_counters = {"loopback": 0, "external": 0, "refused": 0}


def record_loopback() -> None:
    with _lock:
        _counters["loopback"] += 1


def record_refused() -> None:
    with _lock:
        _counters["refused"] += 1


def counters() -> dict:
    with _lock:
        return dict(_counters)


def reset() -> None:
    with _lock:
        for key in _counters:
            _counters[key] = 0


def sockets() -> dict:
    """Live socket table, filtered to established non-loopback connections.

    Runs `ss -tn` where available and `netstat -an` otherwise, with no user
    input reaching the command line — the same check you would run in a
    terminal, surfaced in the app so you do not have to.
    """
    command = None
    if shutil.which("ss"):
        command = ["ss", "-tn"]
    elif shutil.which("netstat"):
        command = ["netstat", "-an"]
    if not command:
        return {"available": False, "reason": "neither ss nor netstat is installed",
                "established_external": [], "raw": ""}
    try:
        completed = subprocess.run(command, capture_output=True, text=True, timeout=4.0)
    except (subprocess.SubprocessError, OSError) as exc:
        return {"available": False, "reason": str(exc)[:160],
                "established_external": [], "raw": ""}

    output = completed.stdout or ""
    external = []
    for line in output.splitlines():
        if "ESTAB" not in line.upper():
            continue
        peers = [token for token in line.split() if _looks_like_endpoint(token)]
        remote = peers[-1] if peers else ""
        if remote and not _is_loopback(remote):
            external.append(line.strip())
    return {
        "available": True,
        "command": " ".join(command),
        "established_external": external,
        "external_count": len(external),
        "raw": "\n".join(output.splitlines()[:40]),
    }


def _looks_like_endpoint(token: str) -> bool:
    return ":" in token and any(ch.isdigit() for ch in token.rsplit(":", 1)[-1])


def _is_loopback(endpoint: str) -> bool:
    host = endpoint.rsplit(":", 1)[0].strip("[]")
    return host in ("127.0.0.1", "::1", "localhost", "0.0.0.0", "*") or host.startswith("127.")
