"""The device profile pack: loading, validating and matching.

A profile is a YAML file describing one device's status LED and the patterns
it emits. The browser's DSP produces a *pattern descriptor* — colour, kind,
frequency, duty cycle, pulse groups, inter-group gap — and this module scores
that descriptor against every pattern in the pack.

Matching is deliberately not a lookup. Real captures land near a documented
pattern, never on it: a board's "3 blinks per second" measures as 2.87 Hz with
a 0.34 duty cycle. Each declared field contributes a graded sub-score, the
sub-scores are weighted by how diagnostic that field is, and the result is a
ranked candidate list rather than a verdict. When nothing scores above the
weak threshold the caller takes the unknown-device path and hands the raw
descriptor to the model.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, asdict
from pathlib import Path
from typing import Any

try:  # PyYAML if the environment has it, our subset parser otherwise.
    import yaml as _yaml

    def _parse_yaml(text: str):
        return _yaml.safe_load(text)

    YAML_BACKEND = "pyyaml"
except ImportError:  # pragma: no cover - depends on the host
    from . import yamlmini as _yaml

    def _parse_yaml(text: str):
        return _yaml.load(text)

    YAML_BACKEND = "yamlmini"


MATCH_THRESHOLD = 0.62
WEAK_THRESHOLD = 0.40

# A pulse-count disagreement ("3 flashes" observed against a documented "4
# flashes") can never be promoted to a confident match, however well colour and
# timing agree: they are two different documented codes, not one noisy reading.
# The candidate stays visible and ranked, capped just under the match line.
GROUP_MISMATCH_CAP = 0.58

# Patterns are scored on the fields the observation actually carries. A pattern
# whose most diagnostic fields went unobserved should not score as if it had
# been confirmed, so the result is scaled by how much of its declared weight
# the observation could speak to at all.
COVERAGE_FLOOR = 0.55

# A weighted average alone lets three agreeing fields carry one that flatly
# disagrees — and the disagreeing field is usually the discriminating one.
# Genetec's major and minor faults differ only in rate: same colour, same kind,
# same duty window. So the average is scaled by its own weakest sub-score.
WEAKEST_LINK_FLOOR = 0.55

# A pattern that pins down colour, kind and rate and matches all three is
# stronger evidence than one that pins down rate alone and matches it — but
# both score a flat 1.0 on their own declared fields, and the vaguer one then
# wins on load order. Digital Check publishes bare rate classes with no colour,
# so without this every slow green blink in the pack resolves to "Very Slow
# Blink" instead of to the device that documents that exact state. Scaling by
# how much the pattern committed to breaks those ties toward the specific.
SPECIFICITY_FLOOR = 0.85

# How much each descriptor field is worth when a pattern declares it. Colour
# and pulse grouping carry the most information: vendors reuse frequencies
# across states far more often than they reuse a colour/grouping pair.
FIELD_WEIGHTS = {
    "color": 1.4,
    "kind": 0.8,
    "groups": 2.6,
    "frequency_hz": 1.2,
    "duty": 0.7,
    "gap_ms": 0.9,
    "period_ms": 1.0,
}

MAX_DECLARED_WEIGHT = sum(FIELD_WEIGHTS.values())

VALID_KINDS = {"repeating", "grouped", "solid", "off", "irregular"}
VALID_SEVERITIES = {"critical", "warning", "info", "ok", "progress"}


class ProfileError(ValueError):
    """A profile file is malformed. Raised at load time, never at match time."""


@dataclass
class Candidate:
    device_id: str
    device_name: str
    vendor: str
    state: str
    summary: str
    severity: str
    action: str
    score: float
    verdict: str          # "match" | "weak" | "reject"
    evidence: list        # [{field, observed, expected, score}]
    docs: str = ""

    def to_dict(self) -> dict:
        return asdict(self)


class ProfilePack:
    """Every profile on disk, loaded once at startup."""

    def __init__(self, devices: list[dict], backend: str = YAML_BACKEND):
        self.devices = devices
        self.backend = backend

    # -- loading ------------------------------------------------------------

    @classmethod
    def load(cls, directory: Path) -> "ProfilePack":
        directory = Path(directory)
        if not directory.is_dir():
            raise ProfileError(f"profile directory not found: {directory}")
        devices = []
        for path in sorted(directory.glob("*.yaml")) + sorted(directory.glob("*.yml")):
            try:
                raw = _parse_yaml(path.read_text(encoding="utf-8"))
            except Exception as exc:  # surface the filename, the parser won't
                raise ProfileError(f"{path.name}: {exc}") from exc
            devices.append(_validate(raw, path.name))
        if not devices:
            raise ProfileError(f"no profiles found in {directory}")
        ids = [d["id"] for d in devices]
        duplicates = {i for i in ids if ids.count(i) > 1}
        if duplicates:
            raise ProfileError(f"duplicate profile ids: {sorted(duplicates)}")
        return cls(devices)

    # -- queries ------------------------------------------------------------

    def summary(self) -> list[dict]:
        return [
            {
                "id": d["id"],
                "name": d["name"],
                "vendor": d.get("vendor", ""),
                "category": d.get("category", ""),
                "source": d.get("source", ""),
                "patterns": len(d["patterns"]),
                "led": d.get("led", {}),
            }
            for d in self.devices
        ]

    def get(self, device_id: str) -> dict | None:
        for d in self.devices:
            if d["id"] == device_id:
                return d
        return None

    def pattern_count(self) -> int:
        return sum(len(d["patterns"]) for d in self.devices)

    # -- matching -----------------------------------------------------------

    def match(self, descriptor: dict, device_id: str | None = None, limit: int = 5) -> list[Candidate]:
        """Rank every pattern in the pack against one observed descriptor.

        `device_id` restricts the search to a single device, which is what the
        UI does once the user has picked a device from the list — it turns a
        pack-wide search into a confirmation and lifts scores accordingly.
        """
        pool = [self.get(device_id)] if device_id else self.devices
        pool = [d for d in pool if d]
        scored: list[Candidate] = []
        for device in pool:
            for pattern in device["patterns"]:
                score, evidence = score_pattern(descriptor, pattern["match"])
                scored.append(
                    Candidate(
                        device_id=device["id"],
                        device_name=device["name"],
                        vendor=device.get("vendor", ""),
                        state=pattern["state"],
                        summary=pattern.get("summary", pattern["state"]),
                        severity=pattern.get("severity", "info"),
                        action=(pattern.get("action") or "").strip(),
                        score=round(score, 4),
                        verdict=_verdict(score),
                        evidence=evidence,
                        docs=device.get("source", ""),
                    )
                )
        scored.sort(key=lambda c: c.score, reverse=True)
        return scored[:limit]


# --- scoring ----------------------------------------------------------------

def score_pattern(observed: dict, spec: dict) -> tuple[float, list[dict]]:
    """Score one observed descriptor against one pattern spec.

    Returns (score in 0..1, per-field evidence). A colour contradiction is the
    only hard veto — a red LED is never a green pattern, however well the
    timing lines up.
    """
    evidence: list[dict] = []
    total_weight = 0.0
    total_score = 0.0
    declared_weight = 0.0
    group_mismatch = False
    weakest = 1.0

    for field, expected in spec.items():
        if expected is None or field not in FIELD_WEIGHTS:
            continue
        weight = FIELD_WEIGHTS[field]
        declared_weight += weight
        value = observed.get(field)
        sub = _score_field(field, value, expected)
        if sub is None:  # observation lacks the field: neither credit nor blame
            evidence.append({"field": field, "observed": None, "expected": expected,
                             "score": None, "note": "not observed"})
            continue
        if field == "color" and sub == 0.0:
            evidence.append({"field": field, "observed": value, "expected": expected,
                             "score": 0.0, "note": "colour contradiction"})
            return 0.0, evidence
        if field == "groups" and sub < 1.0:
            group_mismatch = True
        if field != "color":
            weakest = min(weakest, sub)
        evidence.append({"field": field, "observed": value, "expected": expected,
                         "score": round(sub, 3)})
        total_weight += weight
        total_score += weight * sub

    if total_weight == 0:
        return 0.0, evidence

    score = total_score / total_weight
    coverage = total_weight / declared_weight if declared_weight else 1.0
    score *= COVERAGE_FLOOR + (1.0 - COVERAGE_FLOOR) * coverage
    score *= WEAKEST_LINK_FLOOR + (1.0 - WEAKEST_LINK_FLOOR) * weakest
    specificity = declared_weight / MAX_DECLARED_WEIGHT
    score *= SPECIFICITY_FLOOR + (1.0 - SPECIFICITY_FLOOR) * specificity
    if weakest < 0.75:
        evidence.append({"field": "_weakest", "observed": round(weakest, 3), "expected": 1.0,
                         "score": round(weakest, 3),
                         "note": "one declared field disagrees with the capture"})
    if coverage < 1.0:
        evidence.append({"field": "_coverage", "observed": round(coverage, 3),
                         "expected": 1.0, "score": round(coverage, 3),
                         "note": "pattern declares fields this capture did not measure"})
    if group_mismatch and score > GROUP_MISMATCH_CAP:
        score = GROUP_MISMATCH_CAP
        evidence.append({"field": "_cap", "observed": None, "expected": None, "score": None,
                         "note": "capped below match: pulse counts disagree"})
    return score, evidence


def _score_field(field: str, value, expected):
    if value is None:
        return None
    if field == "color":
        return _score_color(value, expected)
    if field == "kind":
        return 1.0 if str(value) == str(expected) else 0.25
    if field == "groups":
        return _score_groups(value, expected)
    return _score_window(value, expected, field)


def _score_color(value, expected) -> float:
    if isinstance(expected, list):
        return max(_score_color(value, e) for e in expected)
    expected = str(expected).lower()
    value = str(value).lower()
    if expected in ("any", "*"):
        return 0.6
    if value == expected:
        return 1.0
    # Hues that a cheap CMOS sensor genuinely confuses at distance, kept
    # deliberately short — this is a tolerance, not a synonym table.
    near = {("amber", "orange"), ("amber", "yellow"), ("orange", "yellow"),
            ("cyan", "blue"), ("white", "cyan")}
    if (value, expected) in near or (expected, value) in near:
        return 0.75
    return 0.0


def _score_groups(value, expected) -> float:
    """Compare observed pulse groups (e.g. [3, 2]) with a documented sequence."""
    if not isinstance(value, (list, tuple)):
        value = [value]
    if not isinstance(expected, (list, tuple)):
        expected = [expected]
    value = [int(v) for v in value]
    expected = [int(e) for e in expected]
    if value == expected:
        return 1.0
    if len(value) != len(expected):
        return 0.15
    # Same shape, wrong counts: score by how far off each count is. Being one
    # pulse out is a plausible miscount; being three out is a different code.
    errors = [abs(a - b) for a, b in zip(value, expected)]
    worst = max(errors)
    return max(0.0, 1.0 - 0.5 * worst)


def _score_window(value, expected, field: str) -> float:
    """Score a numeric observation against a [low, high] window or a point.

    Inside the window scores 1.0. Outside, the score decays exponentially over
    a tolerance derived from the window's own width, so a tight documented
    range punishes drift harder than a loose one.
    """
    try:
        value = float(value)
    except (TypeError, ValueError):
        return None
    if isinstance(expected, (list, tuple)) and len(expected) == 2:
        low, high = float(expected[0]), float(expected[1])
    else:
        point = float(expected)
        slack = max(abs(point) * 0.15, _floor_slack(field))
        low, high = point - slack, point + slack
    if low > high:
        low, high = high, low
    if low <= value <= high:
        return 1.0
    distance = low - value if value < low else value - high
    tolerance = max((high - low) * 0.6, _floor_slack(field))
    return math.exp(-distance / tolerance)


def _floor_slack(field: str) -> float:
    """A minimum tolerance per unit, so near-zero windows stay matchable."""
    return {"frequency_hz": 0.25, "duty": 0.08, "gap_ms": 120.0, "period_ms": 60.0}.get(field, 0.1)


def _verdict(score: float) -> str:
    if score >= MATCH_THRESHOLD:
        return "match"
    if score >= WEAK_THRESHOLD:
        return "weak"
    return "reject"


# --- validation -------------------------------------------------------------

def _validate(raw: Any, filename: str) -> dict:
    if not isinstance(raw, dict):
        raise ProfileError(f"{filename}: top level must be a mapping")
    for key in ("id", "name", "patterns"):
        if not raw.get(key):
            raise ProfileError(f"{filename}: missing required key '{key}'")
    if not isinstance(raw["patterns"], list):
        raise ProfileError(f"{filename}: 'patterns' must be a list")

    seen_states = set()
    for index, pattern in enumerate(raw["patterns"]):
        where = f"{filename}: pattern {index + 1}"
        if not isinstance(pattern, dict):
            raise ProfileError(f"{where}: must be a mapping")
        if not pattern.get("state"):
            raise ProfileError(f"{where}: missing 'state'")
        if pattern["state"] in seen_states:
            raise ProfileError(f"{where}: duplicate state '{pattern['state']}'")
        seen_states.add(pattern["state"])
        severity = pattern.get("severity", "info")
        if severity not in VALID_SEVERITIES:
            raise ProfileError(f"{where}: severity '{severity}' not in {sorted(VALID_SEVERITIES)}")
        spec = pattern.get("match")
        if not isinstance(spec, dict) or not spec:
            raise ProfileError(f"{where}: 'match' must be a non-empty mapping")
        unknown = set(spec) - set(FIELD_WEIGHTS)
        if unknown:
            raise ProfileError(f"{where}: unknown match fields {sorted(unknown)}")
        if "kind" in spec and spec["kind"] not in VALID_KINDS:
            raise ProfileError(f"{where}: kind '{spec['kind']}' not in {sorted(VALID_KINDS)}")
        for field in ("frequency_hz", "duty", "gap_ms", "period_ms"):
            value = spec.get(field)
            if isinstance(value, (list, tuple)) and len(value) != 2:
                raise ProfileError(f"{where}: '{field}' window needs exactly [low, high]")
        if "groups" in spec:
            groups = spec["groups"]
            if not isinstance(groups, (list, tuple)) or not groups:
                raise ProfileError(f"{where}: 'groups' must be a non-empty list")
            if any(not isinstance(g, int) or g < 0 for g in groups):
                raise ProfileError(f"{where}: 'groups' must be non-negative integers")
    return raw
