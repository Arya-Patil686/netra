"""Structural analysis of an extracted stack trace.

Two callers need this. The prompt builder uses it to hand the model a parsed
skeleton instead of a wall of text — small models reason far better about
"ModuleNotFoundError, module 'requests', at app.py:12" than about twenty lines
of traceback. The rule engine uses it to answer without a model at all.

Deliberately syntactic. Nothing here guesses at causes; that is the model's
job, and where the rule engine does guess it says so.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field, asdict


@dataclass
class TraceAnalysis:
    language: str = "unknown"
    framework: str = ""
    error_class: str = ""
    message: str = ""
    location: str = ""
    frames: list = field(default_factory=list)
    signals: list = field(default_factory=list)
    confidence: float = 0.0

    def to_dict(self) -> dict:
        return asdict(self)


# Ordered: the first detector whose anchor matches wins, so put the
# unambiguous anchors (Go's "panic:", Python's "Traceback") before the loose
# ones. Each entry is (language, anchor pattern, parser).
def analyse(text: str) -> TraceAnalysis:
    text = (text or "").strip()
    if not text:
        return TraceAnalysis()
    for detector in (_python, _node, _java, _go, _rust, _cxx, _dotnet, _shell):
        result = detector(text)
        if result:
            result.framework = result.framework or _framework(text)
            return result
    return _generic(text)


# --- per-language detectors -------------------------------------------------

def _python(text: str) -> TraceAnalysis | None:
    if "Traceback (most recent call last)" not in text and not re.search(
        r"^\s*(?:File \"[^\"]+\", line \d+)", text, re.M
    ):
        return None
    frames = [
        {"file": m.group(1), "line": int(m.group(2)), "symbol": m.group(3) or ""}
        for m in re.finditer(r'File "([^"]+)", line (\d+)(?:, in (\S+))?', text)
    ]
    error_class, message = "", ""
    for line in reversed([l for l in text.splitlines() if l.strip()]):
        m = re.match(r"^([A-Za-z_][\w.]*(?:Error|Exception|Warning|Exit|Interrupt))\s*:?\s*(.*)$", line.strip())
        if m:
            error_class, message = m.group(1), m.group(2).strip()
            break
    signals = []
    if "During handling of the above exception" in text:
        signals.append("chained exception — the reported error is not the original one")
    if "asyncio" in text or "await" in text:
        signals.append("async stack")
    return TraceAnalysis(
        language="python",
        error_class=error_class,
        message=message,
        location=f"{frames[-1]['file']}:{frames[-1]['line']}" if frames else "",
        frames=frames[-6:],
        signals=signals,
        confidence=0.95 if error_class else 0.7,
    )


def _node(text: str) -> TraceAnalysis | None:
    if not re.search(r"^\s+at\s+.+\(?.*:\d+:\d+\)?", text, re.M):
        return None
    frames = [
        {"symbol": (m.group(1) or "").strip(), "file": m.group(2), "line": int(m.group(3))}
        for m in re.finditer(r"^\s+at\s+(?:([^(]+?)\s+)?\(?([^\s()]+):(\d+):(\d+)\)?", text, re.M)
    ]
    header = next((l.strip() for l in text.splitlines() if l.strip() and not l.strip().startswith("at ")), "")
    m = re.match(r"^(?:Uncaught\s+)?([A-Za-z_$][\w$]*Error|[A-Za-z_$][\w$]*Exception)\s*:\s*(.*)$", header)
    error_class, message = (m.group(1), m.group(2)) if m else ("", header)
    signals = []
    if re.search(r"\bERR_MODULE_NOT_FOUND|Cannot find module\b", text):
        signals.append("module resolution failure")
    if "node_modules" in text:
        signals.append("frame inside node_modules — the throw may not be your code")
    return TraceAnalysis(
        language="javascript",
        error_class=error_class,
        message=message.strip(),
        location=f"{frames[0]['file']}:{frames[0]['line']}" if frames else "",
        frames=frames[:6],
        signals=signals,
        confidence=0.9 if error_class else 0.65,
    )


def _java(text: str) -> TraceAnalysis | None:
    if not re.search(r"^\s+at\s+[\w$.]+\([\w$.]+\.(?:java|kt):\d+\)", text, re.M):
        return None
    frames = [
        {"symbol": m.group(1), "file": m.group(2), "line": int(m.group(3))}
        for m in re.finditer(r"^\s+at\s+([\w$.]+)\(([\w$.]+\.(?:java|kt)):(\d+)\)", text, re.M)
    ]
    m = re.search(r"^(?:\s*(?:Caused by|Exception in thread \"[^\"]+\"|FATAL EXCEPTION:.*)\s*:?\s*)?"
                  r"([\w.$]+(?:Exception|Error))(?::\s*(.*))?$", text, re.M)
    error_class = m.group(1) if m else ""
    message = (m.group(2) or "").strip() if m else ""
    causes = re.findall(r"Caused by:\s*([\w.$]+(?:Exception|Error))(?::\s*(.*))?", text)
    signals = []
    if causes:
        signals.append(f"root cause chain ends at {causes[-1][0]}")
        error_class, message = causes[-1][0], (causes[-1][1] or "").strip()
    language = "kotlin" if any(f["file"].endswith(".kt") for f in frames) else "java"
    if "FATAL EXCEPTION" in text or "AndroidRuntime" in text:
        signals.append("Android runtime crash (logcat)")
    return TraceAnalysis(
        language=language,
        framework="android" if ("AndroidRuntime" in text or "FATAL EXCEPTION" in text) else "",
        error_class=error_class,
        message=message,
        location=f"{frames[0]['file']}:{frames[0]['line']}" if frames else "",
        frames=frames[:6],
        signals=signals,
        confidence=0.92 if error_class else 0.7,
    )


def _go(text: str) -> TraceAnalysis | None:
    if not re.search(r"^panic:|goroutine \d+ \[", text, re.M):
        return None
    m = re.search(r"^panic:\s*(.*)$", text, re.M)
    message = m.group(1).strip() if m else ""
    frames = [
        {"symbol": m.group(1), "file": m.group(2), "line": int(m.group(3))}
        for m in re.finditer(r"^(\S+)\([^)]*\)\n\s+(\S+\.go):(\d+)", text, re.M)
    ]
    error_class = "runtime error" if "runtime error" in message else "panic"
    signals = ["nil pointer dereference"] if "nil pointer dereference" in text else []
    return TraceAnalysis(
        language="go", error_class=error_class, message=message,
        location=f"{frames[0]['file']}:{frames[0]['line']}" if frames else "",
        frames=frames[:6], signals=signals, confidence=0.9,
    )


def _rust(text: str) -> TraceAnalysis | None:
    m = re.search(r"thread '([^']+)' panicked at ([^\s:]+):(\d+):(\d+):\s*\n?\s*(.*)", text)
    if not m:
        m2 = re.search(r"^error\[(E\d+)\]:\s*(.*)$", text, re.M)
        if not m2:
            return None
        location = ""
        loc = re.search(r"^\s*-->\s*(\S+):(\d+):(\d+)", text, re.M)
        if loc:
            location = f"{loc.group(1)}:{loc.group(2)}"
        return TraceAnalysis(language="rust", error_class=m2.group(1), message=m2.group(2).strip(),
                             location=location, signals=["compile error"], confidence=0.93)
    return TraceAnalysis(
        language="rust", error_class="panic", message=m.group(5).strip(),
        location=f"{m.group(2)}:{m.group(3)}",
        frames=[{"symbol": f"thread '{m.group(1)}'", "file": m.group(2), "line": int(m.group(3))}],
        confidence=0.93,
    )


def _cxx(text: str) -> TraceAnalysis | None:
    m = re.search(r"^(\S+\.(?:c|cc|cpp|cxx|h|hpp)):(\d+):(?:(\d+):)?\s*(error|fatal error):\s*(.*)$",
                  text, re.M | re.I)
    if m:
        return TraceAnalysis(
            language="c/c++", error_class=m.group(4).lower(), message=m.group(5).strip(),
            location=f"{m.group(1)}:{m.group(2)}",
            frames=[{"file": m.group(1), "line": int(m.group(2)), "symbol": ""}],
            signals=["compile error"], confidence=0.9,
        )
    if re.search(r"Segmentation fault|SIGSEGV|core dumped|AddressSanitizer", text):
        sig = re.search(r"(SIGSEGV|SIGABRT|SIGBUS|SIGFPE)", text)
        return TraceAnalysis(
            language="c/c++", error_class=sig.group(1) if sig else "SIGSEGV",
            message=re.sub(r"\s+", " ", text.strip())[:200],
            signals=["memory fault — the reported location is where it died, not where it broke"],
            confidence=0.75,
        )
    return None


def _dotnet(text: str) -> TraceAnalysis | None:
    if not re.search(r"^\s+at\s+[\w.<>`]+\(.*\)\s+in\s+.+:line \d+", text, re.M):
        return None
    frames = [
        {"symbol": m.group(1), "file": m.group(2), "line": int(m.group(3))}
        for m in re.finditer(r"^\s+at\s+([\w.<>`]+)\(.*\)\s+in\s+(.+):line (\d+)", text, re.M)
    ]
    m = re.search(r"^([\w.]+Exception)\s*:\s*(.*)$", text, re.M)
    return TraceAnalysis(
        language="c#", error_class=m.group(1) if m else "", message=(m.group(2).strip() if m else ""),
        location=f"{frames[0]['file']}:{frames[0]['line']}" if frames else "",
        frames=frames[:6], confidence=0.88,
    )


def _shell(text: str) -> TraceAnalysis | None:
    patterns = [
        (r"command not found", "command-not-found"),
        (r"Permission denied", "permission-denied"),
        (r"No such file or directory", "enoent"),
        (r"Address already in use|EADDRINUSE", "port-in-use"),
        (r"Connection refused|ECONNREFUSED", "connection-refused"),
        (r"exit code (\d+)|exited with code (\d+)", "nonzero-exit"),
    ]
    for pattern, name in patterns:
        if re.search(pattern, text, re.I):
            return TraceAnalysis(
                language="shell", error_class=name,
                message=re.sub(r"\s+", " ", text.strip())[:240],
                signals=["single-line tool output, not a stack trace"],
                confidence=0.6,
            )
    return None


def _generic(text: str) -> TraceAnalysis:
    m = re.search(r"\b([A-Z][\w.]*(?:Error|Exception|Fault|Failure))\b\s*:?\s*(.*)", text)
    return TraceAnalysis(
        language="unknown",
        error_class=m.group(1) if m else "",
        message=(m.group(2).strip() if m else re.sub(r"\s+", " ", text)[:240]),
        signals=["language not identified — the model reasons from raw text"],
        confidence=0.3,
    )


def _framework(text: str) -> str:
    for pattern, name in (
        (r"django|wsgi\.py|settings\.py", "django"),
        (r"flask|werkzeug", "flask"),
        (r"fastapi|starlette|uvicorn", "fastapi"),
        (r"next[/\\]dist|next\.config", "next.js"),
        (r"react-dom|useEffect|useState|\.[jt]sx:", "react"),
        (r"express[/\\]lib", "express"),
        (r"org\.springframework", "spring"),
        (r"androidx?\.", "android"),
        (r"pytest|_pytest", "pytest"),
        (r"docker|containerd", "docker"),
    ):
        if re.search(pattern, text, re.I):
            return name
    return ""
