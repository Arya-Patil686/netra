"""A dependency-free loader for the restricted YAML subset NETRA's device
profiles are written in.

Termux images do not reliably ship PyYAML, and requiring a `pip install` on a
phone with no network is a poor trade. The profile pack only
uses mappings, block sequences, scalars, inline flow sequences and `|` block
strings, so parsing it here costs less than depending on it being installed.

`server.profiles` prefers the real PyYAML when it is importable and falls back
to this. Both paths are covered by the same tests.
"""

from __future__ import annotations

import re


class YamlMiniError(ValueError):
    pass


_NUM_RE = re.compile(r"^-?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][-+]?\d+)?$")


def load(text: str):
    """Parse a YAML document into Python data. Returns None for an empty doc."""
    lines = _tokenize(text)
    if not lines:
        return None
    value, index = _parse_block(lines, 0, lines[0][0])
    if index != len(lines):
        raise YamlMiniError(f"trailing content at line {lines[index][2]}")
    return value


# --- lexing -----------------------------------------------------------------

def _tokenize(text: str):
    """Return [(indent, content, line_number)], with comments and blanks gone
    and `|` block scalars folded into the line that introduced them."""
    raw = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    out = []
    i = 0
    while i < len(raw):
        line = raw[i]
        stripped = _strip_comment(line)
        if not stripped.strip():
            i += 1
            continue
        if stripped.lstrip().startswith("---") and stripped.strip() == "---":
            i += 1
            continue
        indent = len(stripped) - len(stripped.lstrip(" "))
        content = stripped.strip()
        if content.endswith("|") or content.endswith("|-") or content.endswith(">"):
            marker = content[-1] if not content.endswith("|-") else "|-"
            head = content[: -len(marker)].rstrip()
            body, i = _read_block_scalar(raw, i + 1, indent)
            if marker == ">":
                body = " ".join(part.strip() for part in body.split("\n") if part.strip())
            elif marker == "|-":
                body = body.rstrip("\n")
            out.append((indent, head + " " + _quote(body), i))
            continue
        out.append((indent, content, i + 1))
        i += 1
    return out


def _read_block_scalar(raw, start, parent_indent):
    """Consume the indented body of a `|` scalar starting at `start`."""
    body_lines = []
    i = start
    block_indent = None
    while i < len(raw):
        line = raw[i]
        if not line.strip():
            body_lines.append("")
            i += 1
            continue
        indent = len(line) - len(line.lstrip(" "))
        if indent <= parent_indent:
            break
        if block_indent is None:
            block_indent = indent
        body_lines.append(line[block_indent:] if len(line) >= block_indent else line.strip())
        i += 1
    while body_lines and not body_lines[-1].strip():
        body_lines.pop()
    return "\n".join(body_lines) + "\n", i


def _strip_comment(line: str) -> str:
    """Drop a trailing `#` comment, respecting quotes."""
    out = []
    quote = None
    prev = ""
    for ch in line:
        if quote:
            out.append(ch)
            if ch == quote and prev != "\\":
                quote = None
        elif ch in "\"'":
            quote = ch
            out.append(ch)
        elif ch == "#" and (not out or out[-1] in " \t"):
            break
        else:
            out.append(ch)
        prev = ch
    return "".join(out).rstrip()


def _quote(value: str) -> str:
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n") + '"'


# --- parsing ----------------------------------------------------------------

def _parse_block(lines, index, indent):
    if index >= len(lines):
        return None, index
    if lines[index][1].startswith("- "):
        return _parse_sequence(lines, index, indent)
    if lines[index][1] == "-":
        return _parse_sequence(lines, index, indent)
    return _parse_mapping(lines, index, indent)


def _parse_sequence(lines, index, indent):
    items = []
    while index < len(lines):
        item_indent, content, lineno = lines[index]
        if item_indent < indent:
            break
        if item_indent > indent:
            raise YamlMiniError(f"unexpected indent at line {lineno}")
        if not (content == "-" or content.startswith("- ")):
            break
        rest = content[2:].strip() if content.startswith("- ") else ""
        index += 1
        if not rest:
            child_indent = lines[index][0] if index < len(lines) else indent
            if index < len(lines) and child_indent > indent:
                value, index = _parse_block(lines, index, child_indent)
            else:
                value = None
            items.append(value)
            continue
        if _looks_like_key(rest):
            # Inline first key of a mapping item: re-inject it as a sibling line
            # at the element's own indent so the mapping parser sees it whole.
            virtual = [(item_indent + 2, rest, lineno)]
            child_start = index
            while child_start < len(lines) and lines[child_start][0] > item_indent:
                virtual.append(lines[child_start])
                child_start += 1
            value, consumed = _parse_mapping(virtual, 0, item_indent + 2)
            if consumed != len(virtual):
                raise YamlMiniError(f"could not parse list item at line {lineno}")
            index = child_start
            items.append(value)
            continue
        items.append(_scalar(rest))
    return items, index


def _parse_mapping(lines, index, indent):
    mapping = {}
    while index < len(lines):
        item_indent, content, lineno = lines[index]
        if item_indent < indent:
            break
        if item_indent > indent:
            raise YamlMiniError(f"unexpected indent at line {lineno}")
        if content.startswith("- "):
            break
        if not _looks_like_key(content):
            raise YamlMiniError(f"expected 'key: value' at line {lineno}: {content!r}")
        key, _, rest = content.partition(":")
        key = _scalar(key.strip())
        rest = rest.strip()
        index += 1
        if rest:
            mapping[key] = _scalar(rest)
            continue
        if index < len(lines) and lines[index][0] > item_indent:
            mapping[key], index = _parse_block(lines, index, lines[index][0])
        elif index < len(lines) and lines[index][0] == item_indent and lines[index][1].startswith("- "):
            mapping[key], index = _parse_sequence(lines, index, item_indent)
        else:
            mapping[key] = None
    return mapping, index


def _looks_like_key(content: str) -> bool:
    quote = None
    prev = ""
    for pos, ch in enumerate(content):
        if quote:
            if ch == quote and prev != "\\":
                quote = None
        elif ch in "\"'":
            quote = ch
        elif ch == ":" and (pos + 1 == len(content) or content[pos + 1] in " \t"):
            return True
        prev = ch
    return False


def _scalar(token: str):
    token = token.strip()
    if not token:
        return None
    if token[0] == '"' and token[-1] == '"' and len(token) > 1:
        return _unescape(token[1:-1])
    if token[0] == "'" and token[-1] == "'" and len(token) > 1:
        return token[1:-1].replace("''", "'")
    if token.startswith("[") and token.endswith("]"):
        inner = token[1:-1].strip()
        if not inner:
            return []
        return [_scalar(part) for part in _split_flow(inner)]
    if token.startswith("{") and token.endswith("}"):
        inner = token[1:-1].strip()
        if not inner:
            return {}
        out = {}
        for part in _split_flow(inner):
            key, _, value = part.partition(":")
            out[_scalar(key.strip())] = _scalar(value.strip())
        return out
    lowered = token.lower()
    if lowered in ("true", "yes", "on"):
        return True
    if lowered in ("false", "no", "off"):
        return False
    if lowered in ("null", "~", "none"):
        return None
    if _NUM_RE.match(token):
        if any(c in token for c in ".eE"):
            return float(token)
        return int(token)
    return token


def _split_flow(inner: str):
    parts, depth, quote, current = [], 0, None, []
    prev = ""
    for ch in inner:
        if quote:
            current.append(ch)
            if ch == quote and prev != "\\":
                quote = None
        elif ch in "\"'":
            quote = ch
            current.append(ch)
        elif ch in "[{":
            depth += 1
            current.append(ch)
        elif ch in "]}":
            depth -= 1
            current.append(ch)
        elif ch == "," and depth == 0:
            parts.append("".join(current).strip())
            current = []
        else:
            current.append(ch)
        prev = ch
    if current:
        parts.append("".join(current).strip())
    return [p for p in parts if p]


def _unescape(text: str) -> str:
    out, i = [], 0
    escapes = {"n": "\n", "t": "\t", "r": "\r", '"': '"', "\\": "\\", "/": "/"}
    while i < len(text):
        ch = text[i]
        if ch == "\\" and i + 1 < len(text):
            out.append(escapes.get(text[i + 1], text[i + 1]))
            i += 2
        else:
            out.append(ch)
            i += 1
    return "".join(out)
