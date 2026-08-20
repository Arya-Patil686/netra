"""Where am I running, and what is this device doing right now?

NETRA's target is Termux on Android; it is developed on a desktop. Those two
environments disagree about almost everything this module asks about — /proc
exists on one and not the other, `ss` ships on one and not the other, thermal
state is a sysfs file on one and a syscall on the other.

Every probe here degrades to `None` rather than raising or guessing. A doctor
report that says "unknown" is useful; one that says "0 °C" because a file was
missing is worse than saying nothing, because it will be believed.

Standard library only, and no new packages on the Termux side — several of
these probes exist specifically to avoid needing `pkg install`.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

# --- environment ------------------------------------------------------------


def is_termux() -> bool:
    prefix = os.environ.get("PREFIX", "")
    return "com.termux" in prefix or Path("/data/data/com.termux/files/usr").is_dir()


def is_android() -> bool:
    return bool(os.environ.get("ANDROID_ROOT")) or Path("/system/build.prop").exists() \
        or is_termux()


def environment() -> dict:
    """A one-line description of the host, for the doctor header and /api/health."""
    if is_termux():
        kind = "termux"
    elif is_android():
        kind = "android"
    elif sys.platform == "darwin":
        kind = "macos"
    elif sys.platform.startswith("linux"):
        kind = "linux"
    else:
        kind = sys.platform
    return {
        "kind": kind,
        "is_target_platform": is_termux(),
        "python": f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}",
        "machine": os.uname().machine if hasattr(os, "uname") else "",
        "prefix": os.environ.get("PREFIX", ""),
        "termux_version": os.environ.get("TERMUX_VERSION", ""),
    }


def android_property(name: str) -> str:
    """Read an Android system property via getprop. Empty string off-Android."""
    if not shutil.which("getprop"):
        return ""
    try:
        result = subprocess.run(["getprop", name], capture_output=True, text=True, timeout=3)
        return result.stdout.strip()
    except (subprocess.SubprocessError, OSError):
        return ""


def device_model() -> str:
    parts = [android_property("ro.product.manufacturer"), android_property("ro.product.model")]
    return " ".join(p for p in parts if p).strip()


# --- memory -----------------------------------------------------------------


def memory() -> dict:
    """Total and available RAM in megabytes, or Nones if it cannot be read.

    `available` matters more than `total` here. The plan budgets ~2.1 GB of
    runtime RAM for a Q4_K_M model, and that has to coexist with Chrome holding
    a camera stream and a WASM OCR engine. Total RAM says the phone can do it;
    available RAM says whether it can do it right now.
    """
    meminfo = Path("/proc/meminfo")
    if meminfo.exists():
        values = {}
        try:
            for line in meminfo.read_text().splitlines():
                key, _, rest = line.partition(":")
                number = rest.strip().split(" ")[0]
                if number.isdigit():
                    values[key] = int(number) // 1024
        except OSError:
            return _empty_memory()
        return {
            "total_mb": values.get("MemTotal"),
            "available_mb": values.get("MemAvailable", values.get("MemFree")),
            "source": "/proc/meminfo",
        }

    if sys.platform == "darwin":
        total = _sysctl_int("hw.memsize")
        return {
            "total_mb": total // (1024 * 1024) if total else None,
            "available_mb": _macos_available_mb(),
            "source": "sysctl",
        }
    return _empty_memory()


def _empty_memory() -> dict:
    return {"total_mb": None, "available_mb": None, "source": "unavailable"}


def _sysctl_int(name: str):
    try:
        result = subprocess.run(["sysctl", "-n", name], capture_output=True, text=True, timeout=3)
        return int(result.stdout.strip())
    except (subprocess.SubprocessError, OSError, ValueError):
        return None


def _macos_available_mb():
    try:
        result = subprocess.run(["vm_stat"], capture_output=True, text=True, timeout=3)
    except (subprocess.SubprocessError, OSError):
        return None
    free_pages = 0
    page_size = 16384
    for line in result.stdout.splitlines():
        if "page size of" in line:
            for token in line.split():
                if token.isdigit():
                    page_size = int(token)
        for label in ("Pages free", "Pages inactive", "Pages speculative"):
            if line.startswith(label):
                digits = "".join(c for c in line.split(":")[1] if c.isdigit())
                if digits:
                    free_pages += int(digits)
    return free_pages * page_size // (1024 * 1024) if free_pages else None


# --- CPU --------------------------------------------------------------------


def cpu() -> dict:
    """Core count, and the big/little split where sysfs exposes it.

    Phone SoCs are heterogeneous — a few fast cores and several slow ones.
    llama.cpp wants to be told a thread count, and the right answer is usually
    the number of *performance* cores rather than every core: scheduling
    inference onto the little cores costs throughput and heats the phone for
    nothing.
    """
    count = os.cpu_count() or 0
    frequencies = []
    cpufreq = Path("/sys/devices/system/cpu")
    if cpufreq.is_dir():
        for index in range(count):
            path = cpufreq / f"cpu{index}" / "cpufreq" / "cpuinfo_max_freq"
            try:
                frequencies.append(int(path.read_text().strip()) // 1000)
            except (OSError, ValueError):
                continue
    result = {"cores": count, "max_mhz": sorted(set(frequencies), reverse=True) or None}
    if frequencies:
        fastest = max(frequencies)
        result["performance_cores"] = sum(1 for f in frequencies if f >= fastest * 0.95)
    result["suggested_threads"] = result.get("performance_cores") or max(1, min(count, 6))
    return result


# --- thermal ----------------------------------------------------------------


def thermal() -> dict:
    """Hottest thermal zone in Celsius, plus battery temperature where available.

    Sustained throughput is not burst throughput. A phone that has been running
    inference for ten minutes is a different machine from a cold one, and the
    only warning you get is this number climbing.
    """
    readings = []
    zones = sorted(Path("/sys/class/thermal").glob("thermal_zone*")) \
        if Path("/sys/class/thermal").is_dir() else []
    for zone in zones:
        try:
            raw = int((zone / "temp").read_text().strip())
        except (OSError, ValueError):
            continue
        # Kernels report millidegrees or degrees depending on the driver.
        celsius = raw / 1000.0 if abs(raw) > 1000 else float(raw)
        if -20 < celsius < 150:
            name = ""
            try:
                name = (zone / "type").read_text().strip()
            except OSError:
                pass
            readings.append({"zone": name or zone.name, "celsius": round(celsius, 1)})

    battery = battery_status()
    hottest = max((r["celsius"] for r in readings), default=None)
    if hottest is None and battery.get("temperature") is not None:
        hottest = battery["temperature"]

    return {
        "hottest_celsius": hottest,
        "zones": sorted(readings, key=lambda r: -r["celsius"])[:5],
        "battery": battery,
        "headroom": _thermal_verdict(hottest),
        "source": "sysfs" if readings else ("termux-battery-status" if battery else "unavailable"),
    }


def _thermal_verdict(celsius):
    if celsius is None:
        return "unknown"
    if celsius < 40:
        return "cool"
    if celsius < 45:
        return "warm"
    if celsius < 50:
        return "hot — expect throughput to drop"
    return "throttling likely"


def battery_status() -> dict:
    """Battery level and temperature via termux-api, if it is installed."""
    if not shutil.which("termux-battery-status"):
        return {}
    try:
        import json
        result = subprocess.run(["termux-battery-status"], capture_output=True,
                                text=True, timeout=5)
        data = json.loads(result.stdout)
        return {
            "percentage": data.get("percentage"),
            "temperature": data.get("temperature"),
            "plugged": data.get("plugged"),
            "health": data.get("health"),
        }
    except Exception:
        return {}


# --- Termux process survival ------------------------------------------------


def wakelock_available() -> bool:
    return bool(shutil.which("termux-wake-lock"))


def acquire_wakelock() -> dict:
    """Take a Termux wakelock so Android does not suspend the server.

    Called by `serve` rather than left to the operator. Android will otherwise
    doze the process during a long generation, and from the outside that is
    indistinguishable from llama-server crashing — which is an hour of
    debugging you do not have at hour 26.

    Android exposes no way to *query* whether a wakelock is held, so the honest
    report is what this call did, not what the state is.
    """
    if not wakelock_available():
        return {"held": False, "reason": "termux-api not installed (pkg install termux-api)"}
    try:
        subprocess.run(["termux-wake-lock"], capture_output=True, timeout=5, check=True)
        return {"held": True, "reason": "acquired by NETRA"}
    except (subprocess.SubprocessError, OSError) as exc:
        return {"held": False, "reason": f"termux-wake-lock failed: {exc}"}


def release_wakelock() -> None:
    if shutil.which("termux-wake-unlock"):
        try:
            subprocess.run(["termux-wake-unlock"], capture_output=True, timeout=5)
        except (subprocess.SubprocessError, OSError):
            pass


def phantom_process_killer() -> dict:
    """Android 12+ terminates long-running child processes of a terminal app.

    It presents as a silent llama-server death mid inference. The setting
    lives in device_config, which normally needs shell
    UID — so from inside Termux this usually cannot be read, let alone changed.
    Report what can be determined and give the exact adb commands otherwise.
    """
    if not is_android():
        return {"applicable": False, "state": "not android"}

    probes = [
        ["/system/bin/device_config", "get", "activity_manager", "max_phantom_processes"],
        ["settings", "get", "global", "settings_enable_monitor_phantom_procs"],
    ]
    for command in probes:
        if not shutil.which(command[0]) and not Path(command[0]).exists():
            continue
        try:
            result = subprocess.run(command, capture_output=True, text=True, timeout=4)
            value = result.stdout.strip()
            if value and value != "null":
                return {"applicable": True, "state": value, "probe": " ".join(command),
                        "mitigated": value.isdigit() and int(value) > 1000 or value == "false"}
        except (subprocess.SubprocessError, OSError):
            continue

    return {
        "applicable": True,
        "state": "unknown",
        "mitigated": None,
        "fix": [
            'adb shell "/system/bin/device_config set_sync_disabled_for_tests persistent"',
            'adb shell "/system/bin/device_config put activity_manager '
            'max_phantom_processes 2147483647"',
        ],
    }


# --- sockets ----------------------------------------------------------------


def established_connections() -> dict:
    """Established non-loopback TCP connections, for the offline proof panel.

    Reads /proc/net/tcp directly on Android. Termux ships neither `ss` nor
    `netstat` — they need `pkg install iproute2` or `net-tools`, and a proof
    panel that depends on an optional package is a proof panel that is blank on
    the one device that matters. The kernel's own table needs nothing installed
    and cannot be out of date.
    """
    procfs = _connections_from_proc()
    if procfs is not None:
        return procfs
    return _connections_from_command()


_TCP_ESTABLISHED = "01"


def _connections_from_proc():
    paths = [Path("/proc/net/tcp"), Path("/proc/net/tcp6")]
    if not any(p.exists() for p in paths):
        return None
    external = []
    total = 0
    for path in paths:
        if not path.exists():
            continue
        try:
            lines = path.read_text().splitlines()[1:]
        except OSError:
            continue
        for line in lines:
            fields = line.split()
            if len(fields) < 4 or fields[3] != _TCP_ESTABLISHED:
                continue
            total += 1
            remote = _parse_proc_endpoint(fields[2])
            local = _parse_proc_endpoint(fields[1])
            if remote and not _is_loopback_ip(remote[0]):
                external.append(f"{local[0]}:{local[1]} -> {remote[0]}:{remote[1]}")
    return {
        "available": True,
        "command": "/proc/net/tcp",
        "established_total": total,
        "established_external": external,
        "external_count": len(external),
        "raw": "\n".join(external[:20]),
    }


def _parse_proc_endpoint(token: str):
    """`0100007F:1F90` -> ('127.0.0.1', 8080). Little-endian hex, IPv4 or IPv6."""
    address, _, port = token.partition(":")
    try:
        port_number = int(port, 16)
    except ValueError:
        return None
    try:
        if len(address) == 8:
            octets = [int(address[i:i + 2], 16) for i in range(0, 8, 2)]
            return (".".join(str(o) for o in reversed(octets)), port_number)
        if len(address) == 32:
            words = [address[i:i + 8] for i in range(0, 32, 8)]
            groups = []
            for word in words:
                octets = [word[i:i + 2] for i in range(0, 8, 2)]
                little = "".join(reversed(octets))
                groups.append(little[:4])
                groups.append(little[4:])
            return (":".join(groups), port_number)
    except ValueError:
        return None
    return None


def _is_loopback_ip(address: str) -> bool:
    if address.startswith("127.") or address == "::1":
        return True
    # IPv4-mapped IPv6 loopback, as /proc renders it.
    return address.lower().endswith("0001") and address.count(":") == 7 \
        and set(address.replace(":", "").rstrip("1")) <= {"0"}


def _connections_from_command():
    command = None
    if shutil.which("ss"):
        command = ["ss", "-tn", "state", "established"]
    elif shutil.which("netstat"):
        command = ["netstat", "-an"]
    if not command:
        return {"available": False, "reason": "no /proc/net/tcp, and neither ss nor netstat",
                "established_external": [], "external_count": 0, "raw": ""}
    try:
        completed = subprocess.run(command, capture_output=True, text=True, timeout=4.0)
    except (subprocess.SubprocessError, OSError) as exc:
        return {"available": False, "reason": str(exc)[:160],
                "established_external": [], "external_count": 0, "raw": ""}

    output = completed.stdout or ""
    external = []
    for line in output.splitlines():
        upper = line.upper()
        if "ESTAB" not in upper:
            continue
        endpoints = [t for t in line.split() if ":" in t and any(c.isdigit() for c in t.rsplit(":", 1)[-1])]
        remote = endpoints[-1] if endpoints else ""
        if remote and not _is_loopback_endpoint(remote):
            external.append(line.strip())
    return {
        "available": True,
        "command": " ".join(command),
        "established_external": external,
        "external_count": len(external),
        "raw": "\n".join(output.splitlines()[:30]),
    }


def _is_loopback_endpoint(endpoint: str) -> bool:
    host = endpoint.rsplit(":", 1)[0].strip("[]")
    return host in ("127.0.0.1", "::1", "localhost", "0.0.0.0", "*") or host.startswith("127.")


def snapshot() -> dict:
    """Everything at once, for /api/health and the preflight check."""
    return {
        "environment": environment(),
        "device": device_model(),
        "memory": memory(),
        "cpu": cpu(),
        "thermal": thermal(),
        "wakelock_available": wakelock_available(),
        "phantom_process_killer": phantom_process_killer(),
    }
