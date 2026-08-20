"""Recover a JSON object from whatever a 1.5B model actually emitted.

Small quantised models follow a JSON instruction most of the time and not all
of the time. They wrap output in code fences, prepend "Here is the JSON:",
leave a trailing comma, use single quotes, or stop one brace short of closing.
Failing the whole diagnosis on any of that would be a self-inflicted wound, so
the response goes through a graded repair: parse as-is, then extract the
outermost object, then apply syntactic repairs, and only then give up.

Every repair applied is reported back so the UI can say the output needed
fixing rather than pretending the model was clean.
"""

from __future__ import annotations

import json
import re


def extract_json(text: str) -> tuple[dict | None, list[str]]:
    """Return (parsed object or None, list of repairs applied)."""
    repairs: list[str] = []
    if not text or not text.strip():
        return None, ["empty response"]

    candidate = text.strip()
    try:
        parsed = json.loads(candidate)
        if isinstance(parsed, dict):
            return parsed, repairs
    except ValueError:
        pass

    fenced = _strip_fences(candidate)
    if fenced != candidate:
        repairs.append("stripped code fence")
        candidate = fenced
        try:
            parsed = json.loads(candidate)
            if isinstance(parsed, dict):
                return parsed, repairs
        except ValueError:
            pass

    block = _outermost_object(candidate)
    if block is None:
        return None, repairs + ["no JSON object found"]
    if block != candidate:
        repairs.append("extracted object from surrounding prose")
    candidate = block

    try:
        return json.loads(candidate), repairs
    except ValueError:
        pass

    for name, repair in (
        ("closed unbalanced braces", _close_braces),
        ("removed trailing commas", _drop_trailing_commas),
        ("converted single quotes", _single_to_double_quotes),
    ):
        repaired = repair(candidate)
        if repaired != candidate:
            candidate = repaired
            repairs.append(name)
            try:
                parsed = json.loads(candidate)
                if isinstance(parsed, dict):
                    return parsed, repairs
            except ValueError:
                continue

    return None, repairs + ["unparseable after repair"]


def _strip_fences(text: str) -> str:
    match = re.search(r"```(?:json|JSON)?\s*(.*?)```", text, re.DOTALL)
    if match:
        return match.group(1).strip()
    if text.startswith("```"):
        return text.lstrip("`").lstrip("json").lstrip("JSON").strip()
    return text


def _outermost_object(text: str) -> str | None:
    """Slice from the first `{` to its matching `}`, ignoring braces in strings.

    If the model stopped early and never closed the object, return everything
    from the opening brace so `_close_braces` can finish the job.
    """
    start = text.find("{")
    if start < 0:
        return None
    depth = 0
    in_string = False
    escaped = False
    for index in range(start, len(text)):
        ch = text[index]
        if in_string:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_string = False
            continue
        if ch == '"':
            in_string = True
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return text[start : index + 1]
    return text[start:]


def _close_braces(text: str) -> str:
    depth = 0
    brackets = 0
    in_string = False
    escaped = False
    for ch in text:
        if in_string:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_string = False
            continue
        if ch == '"':
            in_string = True
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
        elif ch == "[":
            brackets += 1
        elif ch == "]":
            brackets -= 1
    out = text.rstrip().rstrip(",")
    if in_string:
        out += '"'
    out += "]" * max(0, brackets)
    out += "}" * max(0, depth)
    return out


def _drop_trailing_commas(text: str) -> str:
    return re.sub(r",(\s*[}\]])", r"\1", text)


def _single_to_double_quotes(text: str) -> str:
    if '"' in text:
        return text
    return re.sub(r"'([^'\\]*)'", r'"\1"', text)
