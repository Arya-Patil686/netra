"""Prompt construction for both modes.

Constraints that shaped these: the model is 1.5–3B at Q4_K_M, the context is
short, and the output is parsed rather than read. So each prompt hands over a
pre-parsed skeleton instead of raw text, states the JSON shape once, and gives
the model exactly one job. Recognition already happened deterministically —
these prompts only ask for reasoning.
"""

from __future__ import annotations

import json

SCREEN_SYSTEM = (
    "You are NETRA's diagnosis engine. You run offline on a phone. "
    "You are given a program error that was read off a screen with a camera, already parsed. "
    "Explain the probable cause and the fix. Be specific and short. "
    "Never invent file paths, versions or API names that are not in the input. "
    "If the parsed text is too damaged to diagnose, say so in the cause field. "
    "Reply with one JSON object and no other text."
)

SCREEN_SCHEMA = {
    "language": "string",
    "framework": "string or empty",
    "error_class": "string",
    "summary": "one sentence, what went wrong",
    "cause": "two or three sentences, why it went wrong",
    "checks": ["ordered list of 2-4 concrete things to check or run"],
    "patch": "a bare shell command or code diff and nothing else — no prose, no \"run this\" preamble. Empty string if none applies",
    "confidence": "high | medium | low",
}

SIGNAL_SYSTEM = (
    "You are NETRA's signal engine. You run offline on a phone. "
    "A camera measured a status LED and a DSP pipeline turned it into a pattern descriptor. "
    "The measurement is reliable; your job is only to explain what the state means and what to do. "
    "Do not dispute the measured numbers. "
    "Name a device ONLY if it appears under CONFIRMED MATCH. Candidates listed as below threshold "
    "are near misses, not identifications — never report one as the device. "
    "With no confirmed match, set device to 'unidentified', set confidence to 'low', and reason "
    "from the descriptor alone. Reply with one JSON object and no other text."
)

SIGNAL_SCHEMA = {
    "state": "short kebab-case state name such as sd-card-not-found or link-up. "
             "This is NOT the severity — do not put 'critical' here",
    "device": "device name, or 'unidentified'",
    "severity": "critical | warning | info | ok | progress",
    "meaning": "two sentences, what this state means for the device",
    "next_actions": ["ordered list of 2-4 concrete steps"],
    "caveats": ["anything the operator should not conclude from this"],
    "confidence": "high | medium | low",
}


def screen_messages(text: str, analysis: dict, consensus: dict | None = None) -> list[dict]:
    consensus = consensus or {}
    uncertain = consensus.get("uncertain_tokens") or []
    lines = [
        "PARSED ERROR",
        f"language: {analysis.get('language') or 'unknown'}",
        f"framework: {analysis.get('framework') or 'unknown'}",
        f"error class: {analysis.get('error_class') or 'unknown'}",
        f"message: {analysis.get('message') or '(none extracted)'}",
        f"location: {analysis.get('location') or '(none extracted)'}",
    ]
    frames = analysis.get("frames") or []
    if frames:
        lines.append("frames (innermost first):")
        for frame in frames[:5]:
            symbol = frame.get("symbol") or ""
            lines.append(f"  {frame.get('file')}:{frame.get('line')} {symbol}".rstrip())
    if analysis.get("signals"):
        lines.append("structural notes: " + "; ".join(analysis["signals"]))

    if consensus:
        agreement = consensus.get("mean_agreement")
        lines.append("")
        lines.append("OCR RELIABILITY")
        lines.append(
            f"read from {consensus.get('frames_used', '?')} camera frames, "
            f"mean cross-frame agreement {agreement if agreement is not None else '?'}"
        )
        if uncertain:
            listed = ", ".join(f"{t.get('text')!r} ({t.get('agreement')})" for t in uncertain[:6])
            lines.append(f"low-agreement tokens, treat as possibly misread: {listed}")
            lines.append("Do not build the diagnosis on a low-agreement token without saying so.")

    lines += ["", "RAW TEXT", text.strip()[:1200], "",
              "Reply with this JSON shape:", json.dumps(SCREEN_SCHEMA, indent=None)]
    return [{"role": "system", "content": SCREEN_SYSTEM},
            {"role": "user", "content": "\n".join(lines)}]


def signal_messages(descriptor: dict, candidates: list[dict], device: dict | None = None) -> list[dict]:
    lines = [
        "MEASURED PATTERN",
        f"canonical: {descriptor.get('canonical', '(none)')}",
        f"colour: {descriptor.get('color', 'unknown')}",
        f"kind: {descriptor.get('kind', 'unknown')}",
        f"frequency: {descriptor.get('frequency_hz', '?')} Hz",
        f"duty cycle: {descriptor.get('duty', '?')}",
        f"pulse groups: {descriptor.get('groups', [])}",
        f"inter-group gap: {descriptor.get('gap_ms', '?')} ms",
        f"capture: {descriptor.get('samples', '?')} frames at {descriptor.get('fps', '?')} fps, "
        f"decode confidence {descriptor.get('confidence', '?')}",
        "",
    ]
    # Confirmed and near-miss candidates are listed under separate headings, and
    # the near misses are labelled as such in the line itself. A 1.7B model
    # reading a single "CANDIDATES" list treats the top row as the answer
    # whatever its score — measured, not assumed: a 0.61 weak match on a device
    # of an entirely different colour was being reported as a positive
    # identification, which is the one failure this mode cannot have.
    confirmed = [c for c in candidates if c.get("verdict") == "match"][:3]
    near_misses = [c for c in candidates if c.get("verdict") == "weak"][:2]

    if confirmed:
        lines.append("CONFIRMED MATCH — you may name this device")
        for c in confirmed:
            lines.append(
                f"- {c['device_name']} / {c['state']} (score {c['score']}): {c['summary']}"
            )
            if c.get("action"):
                first = c["action"].strip().splitlines()[0]
                lines.append(f"  documented action: {first}")
    else:
        lines.append("CONFIRMED MATCH: none. No profile in the pack matched this pattern.")
        lines.append("Set device to 'unidentified' and confidence to 'low'.")

    if near_misses:
        lines.append("")
        lines.append("BELOW THRESHOLD — near misses, NOT identifications. Do not name these as "
                     "the device. They are listed only so you can mention what it resembles.")
        for c in near_misses:
            lines.append(
                f"- {c['device_name']} / {c['state']} (score {c['score']}, rejected as too weak)"
            )

    if device:
        lines += ["", f"DEVICE CONTEXT: {device.get('name')} by {device.get('vendor', 'unknown')}"]
        if device.get("notes"):
            lines.append(f"notes: {str(device['notes']).strip()[:400]}")

    lines += ["", "Reply with this JSON shape:", json.dumps(SIGNAL_SCHEMA, indent=None)]
    return [{"role": "system", "content": SIGNAL_SYSTEM},
            {"role": "user", "content": "\n".join(lines)}]
