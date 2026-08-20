"""The rule engine: a diagnosis without the model.

NETRA's answer normally comes from the local model. This exists for the two
cases where that is not available — llama-server not yet up during the first
two hours of the build, and any failure at the venue — and it earns its place
either way: it answers in single-digit milliseconds, so the UI can show a
first-pass diagnosis while the model is still loading its context.

Every response is tagged `engine: "rules"`, and the UI prints that tag. A tool
that quietly downgrades and lets you believe you got the model's answer is
worse than one that has no fallback at all.
"""

from __future__ import annotations

import re

from .traces import TraceAnalysis, analyse

# (language or "*", error-class pattern, message pattern, cause, fix, patch)
_RULES = [
    ("python", r"ModuleNotFoundError|ImportError", r"No module named ['\"](?P<mod>[\w.]+)",
     "The interpreter running this file cannot see the package {mod}. Either it was never installed "
     "in this environment, or the process is running against a different interpreter than the one "
     "you installed into.",
     ["Confirm which interpreter is running: python -c \"import sys; print(sys.executable)\"",
      "Install into that interpreter: python -m pip install {mod}",
      "If you use a virtualenv, check it is activated in the shell that starts the process"],
     "python -m pip install {mod}"),

    ("python", r"AttributeError", r"'(?P<obj>[\w.]+)' object has no attribute '(?P<attr>\w+)'",
     "A {obj} reached this line where the code expected something with .{attr}. The usual cause is a "
     "function that returns None on one path, or a name rebound earlier in the scope.",
     ["Print the value's type immediately before the failing line",
      "Check every return path of the function that produced it for a bare return or a missing return",
      "If {obj} is NoneType, the bug is upstream of this frame"],
     ""),

    ("python", r"KeyError", r"(?P<key>.+)",
     "A dictionary lookup for {key} failed. The key is absent, not None — the data shape differs from "
     "what the code assumes.",
     ["Use .get({key}) with an explicit default if absence is legitimate",
      "Log the actual keys at the failing line: print(sorted(d))",
      "If the dict comes from JSON, validate the payload shape at the boundary rather than here"],
     ""),

    ("python", r"IndentationError|SyntaxError", r"(?P<msg>.*)",
     "The file did not parse, so nothing in it ran. {msg}",
     ["Check the line reported and the line directly above it — the parser reports where it gave up, "
      "not where the mistake is",
      "Mixed tabs and spaces produce this with no visible difference in the editor"],
     ""),

    ("javascript", r"TypeError", r"(?:Cannot read propert(?:y|ies) (?:'|\")?(?P<prop>[\w.]+)|"
                                 r"(?P<undef>\w+) is not a function)",
     "Something evaluated to undefined or null where the code dereferenced it. In React this is almost "
     "always a render that runs before the data arrives.",
     ["Guard the access at the render boundary rather than deep in the tree",
      "If the value is fetched, render a loading branch while it is undefined",
      "Optional chaining silences the crash but keeps the empty render — fix the data flow too"],
     ""),

    ("javascript", r".*", r"Cannot find module ['\"](?P<mod>[^'\"]+)",
     "Node's resolver could not find {mod} from this file's directory.",
     ["Install it: npm install {mod}",
      "If it is a local file, check the extension — ESM requires it in relative imports",
      "If it resolves in dev but not in the build, check that it is a dependency and not a devDependency"],
     "npm install {mod}"),

    ("*", r".*", r"EADDRINUSE|Address already in use.*?(?P<port>\d{2,5})?",
     "Another process already holds the port. It is usually the previous run of this same server that "
     "did not exit.",
     ["Find it: lsof -i :PORT   (or: ss -ltnp | grep PORT)",
      "Kill it, or start this instance on a different port"],
     ""),

    ("*", r".*", r"ECONNREFUSED|Connection refused",
     "The TCP connection was refused: something is listening nowhere, or listening on a different "
     "interface than the one being dialled.",
     ["Check the service is actually up",
      "A service bound to 127.0.0.1 is unreachable from another container or host — bind 0.0.0.0",
      "Check the port number on both ends before anything else"],
     ""),

    ("java", r".*NullPointerException", r"(?P<msg>.*)",
     "A reference was null at the point of use. {msg}",
     ["The frame at the top of the trace is where it was dereferenced — the null was assigned earlier",
      "On Android, a null view usually means findViewById ran before setContentView or against the "
      "wrong layout",
      "Compile with -g and read the local variable table if the line has several candidates"],
     ""),

    ("go", r"runtime error", r"index out of range \[(?P<idx>\d+)\] with length (?P<len>\d+)",
     "A slice was indexed at {idx} when its length was {len}. Go slices are zero-based, so the last "
     "valid index is {len} minus one — an off-by-one in a loop bound is the common source.",
     ["Check the loop condition for <= where it should be <",
      "If the length is variable, guard with if i < len(s) rather than trusting an earlier check"],
     ""),

    ("rust", r"panic", r"called `Option::unwrap\(\)` on a `None` value",
     "An unwrap on a None. The panic location is the unwrap, not the reason the value was None.",
     ["Replace with a match or if let to handle the None branch",
      "Use .expect(\"why this cannot be None\") so the next panic explains itself",
      "Trace back to what produced the Option"],
     ""),

    ("c/c++", r"SIGSEGV|error", r"(?P<msg>.*)",
     "A memory fault. Where it died is not where it broke — a corrupted pointer is written long before "
     "it is dereferenced.",
     ["Rebuild with -fsanitize=address -g and run again; ASan reports the allocation site",
      "Check every array bound and every free for a double free or use-after-free",
      "If it only crashes in release, suspect uninitialised memory"],
     ""),

    ("shell", r"command-not-found", r"(?P<msg>.*)",
     "The shell could not find the executable on PATH.",
     ["Check spelling, then: which -a NAME",
      "If it is installed, its directory is missing from PATH in this shell"],
     ""),

    ("shell", r"permission-denied", r"(?P<msg>.*)",
     "The process lacks permission for the target, or the file is not marked executable.",
     ["ls -l the target and compare the owner with the process user",
      "chmod +x for a script that is otherwise fine"],
     ""),
]


def diagnose_trace(text: str) -> dict:
    """Rule-based screen-mode diagnosis. Always returns a usable card."""
    analysis = analyse(text)
    for language, class_pattern, message_pattern, cause, checks, patch in _RULES:
        if language != "*" and language != analysis.language:
            continue
        if not re.search(class_pattern, analysis.error_class or "", re.I):
            continue
        haystack = f"{analysis.message}\n{text}"
        match = re.search(message_pattern, haystack, re.I | re.S)
        if not match:
            continue
        values = {k: (v or "").strip() for k, v in (match.groupdict() or {}).items()}
        values = {k: v for k, v in values.items() if v}
        return _card(analysis, _fill(cause, values), [_fill(c, values) for c in checks],
                     _fill(patch, values), confidence="medium")

    return _card(
        analysis,
        "No rule matched this error class. The structural read below is reliable; the cause is not "
        "something the rule engine knows. Start llama-server for a reasoned diagnosis.",
        ["Search the exact error string with the framework name",
         "Check what changed since the last run that worked"],
        "",
        confidence="low",
    )


def diagnose_signal(descriptor: dict, candidates: list) -> dict:
    """Rule-based signal-mode explanation, used when the model is unavailable."""
    top = candidates[0] if candidates else None
    if top and top.get("verdict") == "match":
        return {
            "engine": "rules",
            "state": top["state"],
            "device": top["device_name"],
            "severity": top.get("severity", "info"),
            "meaning": top.get("summary", ""),
            "next_actions": [line for line in (top.get("action") or "").splitlines() if line.strip()],
            "caveats": ["Read directly from the device profile — no model reasoning was applied."],
            "confidence": "high" if top["score"] >= 0.85 else "medium",
        }
    return {
        "engine": "rules",
        "state": "unknown",
        "device": top["device_name"] if top else "",
        "severity": "info",
        "meaning": f"No profile matched. The measured pattern is {descriptor.get('canonical', 'unresolved')}.",
        "next_actions": [
            "Search the vendor documentation for this device with the pattern descriptor above",
            "If you find the code, add it as a profile: one YAML file per device",
        ],
        "caveats": ["The decode is measurement; the meaning needs either a profile or the model."],
        "confidence": "low",
    }


def _card(analysis: TraceAnalysis, cause: str, checks: list, patch: str, confidence: str) -> dict:
    return {
        "engine": "rules",
        "language": analysis.language,
        "framework": analysis.framework,
        "error_class": analysis.error_class,
        "location": analysis.location,
        "summary": analysis.message or analysis.error_class or "Unrecognised output",
        "cause": cause,
        "checks": checks,
        "patch": patch,
        "confidence": confidence,
        "signals": analysis.signals,
        "analysis": analysis.to_dict(),
    }


def _fill(template: str, values: dict) -> str:
    out = template
    for key, value in values.items():
        out = out.replace("{" + key + "}", value)
    return re.sub(r"\{\w+\}", "that value", out)
