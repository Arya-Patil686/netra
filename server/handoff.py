"""Getting the answer off the phone and into the editor.

Two transports, both with the radios off:

Files — the diagnosis and the patch are written into a folder as ordinary
Markdown and patch files. Whatever already syncs that folder between your
phone and your computer does the transport: Syncthing, a mounted share, adb
pull, or a vendor cross-device suite. NETRA does not reimplement any of that,
and deliberately does not depend on a particular one.

QR — for when there is no shared folder at all. The bundle is compacted until
it fits a scannable symbol, and the caller is told what was dropped.
"""

from __future__ import annotations

import json
import re
import time
from datetime import datetime
from pathlib import Path

from . import qr

# Past this the symbol gets too dense for a webcam to read off a phone screen
# across a desk. Version 20-ish at EC M, the practical ceiling for that
# optical path.
QR_SOFT_LIMIT = 640


def build_bundle(mode: str, title: str, result: dict, source_text: str = "",
                 descriptor: dict | None = None) -> dict:
    """Assemble the transport-independent handoff bundle."""
    stamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    patch = (result.get("patch") or "").strip()
    lines = [
        f"# NETRA — {title}",
        "",
        f"- Captured: {stamp}",
        f"- Mode: {mode}",
        f"- Engine: {result.get('engine', 'unknown')}",
        f"- Confidence: {result.get('confidence', 'unknown')}",
    ]
    if result.get("language"):
        lines.append(f"- Language: {result['language']}"
                     + (f" / {result['framework']}" if result.get("framework") else ""))
    if result.get("location"):
        lines.append(f"- Location: {result['location']}")
    if descriptor and descriptor.get("canonical"):
        lines.append(f"- Pattern: `{descriptor['canonical']}`")

    if result.get("summary") or result.get("meaning"):
        lines += ["", "## What it is", "", result.get("summary") or result.get("meaning", "")]
    if result.get("cause"):
        lines += ["", "## Probable cause", "", result["cause"]]

    steps = result.get("checks") or result.get("next_actions") or []
    if steps:
        lines += ["", "## Next steps", ""]
        lines += [f"{i}. {step}" for i, step in enumerate(steps, 1)]
    if patch:
        lines += ["", "## Patch", "", "```sh" if _looks_like_shell(patch) else "```diff", patch, "```"]
    if result.get("caveats"):
        lines += ["", "## Caveats", ""] + [f"- {c}" for c in result["caveats"]]
    if source_text.strip():
        lines += ["", "## Captured source", "", "```", source_text.strip()[:4000], "```"]
    lines += ["", "---", "Produced on-device by NETRA. No network was used at any point."]

    return {
        "mode": mode,
        "title": title,
        "created_at": time.time(),
        "markdown": "\n".join(lines),
        "patch": patch,
        "slug": _slug(title),
        "result": result,
    }


def write_bundle(bundle: dict, handoff_dir: Path) -> dict:
    """Write the bundle into the export folder. Returns what was written."""
    handoff_dir = Path(handoff_dir).expanduser()
    handoff_dir.mkdir(parents=True, exist_ok=True)
    stamp = datetime.fromtimestamp(bundle["created_at"]).strftime("%Y%m%d-%H%M%S")
    base = f"netra-{stamp}-{bundle['slug']}"

    written = []
    note = handoff_dir / f"{base}.md"
    note.write_text(bundle["markdown"], encoding="utf-8")
    written.append(str(note))

    if bundle["patch"]:
        suffix = ".sh" if _looks_like_shell(bundle["patch"]) else ".patch"
        patch_file = handoff_dir / f"{base}{suffix}"
        content = bundle["patch"] if bundle["patch"].endswith("\n") else bundle["patch"] + "\n"
        if suffix == ".sh":
            content = "#!/bin/sh\n# Suggested by NETRA. Read it before you run it.\n" + content
        patch_file.write_text(content, encoding="utf-8")
        if suffix == ".sh":
            patch_file.chmod(0o755)
        written.append(str(patch_file))

    return {
        "directory": str(handoff_dir),
        "files": written,
        "basename": base,
        "transport": "files",
        "hint": "An ordinary directory. Point your file sync at it, or copy it off with adb pull.",
    }


def qr_payload(bundle: dict) -> tuple[dict, list]:
    """Compact the bundle until it fits a scannable QR. Returns (payload, dropped)."""
    result = bundle["result"]
    dropped: list[str] = []
    payload = {
        "t": "netra",
        "v": 1,
        "m": bundle["mode"],
        "ttl": bundle["title"][:80],
        "sum": (result.get("summary") or result.get("meaning") or "")[:220],
        "fix": bundle["patch"][:320],
        "steps": [s[:120] for s in (result.get("checks") or result.get("next_actions") or [])[:3]],
        "eng": result.get("engine", ""),
        "cf": result.get("confidence", ""),
    }
    if len(json.dumps(payload, separators=(",", ":"))) > QR_SOFT_LIMIT:
        payload["steps"] = payload["steps"][:1]
        dropped.append("next steps beyond the first")
    if len(json.dumps(payload, separators=(",", ":"))) > QR_SOFT_LIMIT:
        payload["sum"] = payload["sum"][:120]
        dropped.append("full summary")
    if len(json.dumps(payload, separators=(",", ":"))) > QR_SOFT_LIMIT:
        payload.pop("steps", None)
        payload["sum"] = ""
        dropped.append("everything except the patch")
    return payload, dropped


def build_qr(bundle: dict, module: int = 4) -> dict:
    payload, dropped = qr_payload(bundle)
    svg, meta = qr.encode_json_svg(payload, ec="M", module=module)
    return {
        "svg": svg,
        "payload": payload,
        "dropped": dropped,
        "transport": "qr",
        **meta,
    }


def _looks_like_shell(patch: str) -> bool:
    if patch.lstrip().startswith(("---", "+++", "diff ", "@@")):
        return False
    first = patch.strip().splitlines()[0] if patch.strip() else ""
    return bool(re.match(r"^[\w./-]+(\s|$)", first))


def _slug(text: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", (text or "scan").lower()).strip("-")
    return (slug or "scan")[:48]
