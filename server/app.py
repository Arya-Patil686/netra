"""The loopback HTTP server: static PWA plus the JSON and SSE API.

Threaded rather than async on purpose. The whole surface is a handful of
endpoints serving one user on one device, and `ThreadingHTTPServer` is in the
standard library on any Termux image. A dependency here would be a dependency
at the venue.
"""

from __future__ import annotations

import json
import mimetypes
import re
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs

from . import __version__, egress, fallback, handoff as handoff_mod
from .config import Config
from .history import History
from .jsonish import extract_json
from .llm import LlamaClient, LlmUnavailable
from .profiles import ProfilePack, YAML_BACKEND
from .prompts import screen_messages, signal_messages
from .traces import analyse

mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("text/javascript", ".js")

# Everything the page is allowed to do. `connect-src 'self'` is the load-bearing
# line: with it, the running page cannot reach any origin but this one, whatever
# the JavaScript tries. The privacy panel quotes this header back verbatim.
CSP = (
    "default-src 'self'; "
    "connect-src 'self'; "
    "script-src 'self' 'wasm-unsafe-eval'; "
    "worker-src 'self' blob:; "
    "child-src 'self' blob:; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob:; "
    "media-src 'self' blob: mediastream:; "
    "font-src 'self'; "
    "form-action 'none'; "
    "frame-ancestors 'none'; "
    "base-uri 'none'"
)


class Services:
    """Everything the handlers need, built once and shared across threads."""

    def __init__(self, config: Config):
        self.config = config
        self.started_at = time.time()
        self.profiles = ProfilePack.load(config.profiles_dir)
        self.history = History(config.db_path)
        self.llm = LlamaClient(config.llama_url, timeout=config.llm_timeout,
                               model_alias=config.model_alias)
        self.lock = threading.Lock()


ROUTES: list[tuple[str, str, str]] = []


def route(method: str, pattern: str):
    def register(function):
        ROUTES.append((method, pattern, function.__name__))
        globals().setdefault("_HANDLERS", {})[function.__name__] = function
        return function
    return register


# --- API handlers -----------------------------------------------------------
# Each returns either a dict (serialised as JSON) or an SSE generator.

@route("GET", r"^/api/health$")
def api_health(services: Services, request, body):
    info = services.llm.info()
    return {
        "ok": True,
        "version": __version__,
        "uptime_s": round(time.time() - services.started_at, 1),
        "yaml_backend": YAML_BACKEND,
        "profiles": {"devices": len(services.profiles.devices),
                     "patterns": services.profiles.pattern_count()},
        "model": info.to_dict(),
        "history": services.history.stats(),
    }


@route("GET", r"^/api/proof$")
def api_proof(services: Services, request, body):
    info = services.llm.info()
    return {
        "server_egress": egress.counters(),
        "non_loopback_possible": False,
        "enforcement": [
            "Content-Security-Policy on every response pins connect-src to 'self'",
            "The model client refuses any endpoint that is not 127.0.0.1 before connecting",
            "The server binds to the loopback interface only",
        ],
        "csp": CSP,
        "bind": f"{services.config.host}:{services.config.port}",
        "model_endpoint": services.config.llama_url,
        "model": info.to_dict(),
        "sockets": egress.sockets(),
        "checked_at": time.time(),
    }


@route("GET", r"^/api/profiles$")
def api_profiles(services: Services, request, body):
    return {"devices": services.profiles.summary(), "backend": services.profiles.backend}


@route("GET", r"^/api/profiles/(?P<device_id>[\w.-]+)$")
def api_profile(services: Services, request, body, device_id: str = ""):
    device = services.profiles.get(device_id)
    if not device:
        return _error(404, f"no profile with id '{device_id}'")
    return device


@route("POST", r"^/api/signal/match$")
def api_signal_match(services: Services, request, body):
    descriptor = body.get("descriptor") or {}
    if not descriptor:
        return _error(400, "descriptor is required")
    candidates = [c.to_dict() for c in
                  services.profiles.match(descriptor, body.get("device_id"), limit=body.get("limit", 5))]
    return {
        "descriptor": descriptor,
        "candidates": candidates,
        "resolution": _resolution(candidates),
        "rules": fallback.diagnose_signal(descriptor, candidates),
    }


@route("POST", r"^/api/screen/analyse$")
def api_screen_analyse(services: Services, request, body):
    text = body.get("text") or ""
    if not text.strip():
        return _error(400, "text is required")
    analysis = analyse(text)
    return {"analysis": analysis.to_dict(), "rules": fallback.diagnose_trace(text)}


@route("POST", r"^/api/screen/diagnose$")
def api_screen_diagnose(services: Services, request, body):
    text = (body.get("text") or "").strip()
    if not text:
        return _error(400, "text is required")
    analysis = analyse(text).to_dict()
    consensus = body.get("consensus") or {}
    messages = screen_messages(text, analysis, consensus)
    rules = fallback.diagnose_trace(text)
    return _model_stream(services, messages, rules, extra={"analysis": analysis}, mode="screen")


@route("POST", r"^/api/signal/explain$")
def api_signal_explain(services: Services, request, body):
    descriptor = body.get("descriptor") or {}
    if not descriptor:
        return _error(400, "descriptor is required")
    candidates = [c.to_dict() for c in
                  services.profiles.match(descriptor, body.get("device_id"), limit=5)]
    device = services.profiles.get(candidates[0]["device_id"]) if candidates else None
    messages = signal_messages(descriptor, candidates, device)
    rules = fallback.diagnose_signal(descriptor, candidates)
    return _model_stream(services, messages, rules, mode="signal",
                         extra={"candidates": candidates, "resolution": _resolution(candidates)})


@route("GET", r"^/api/history$")
def api_history_list(services: Services, request, body):
    query = parse_qs(urlparse(request.path).query)
    limit = int((query.get("limit") or ["50"])[0])
    mode = (query.get("mode") or [None])[0]
    return {"scans": services.history.list(limit=limit, mode=mode),
            "stats": services.history.stats()}


@route("POST", r"^/api/history$")
def api_history_add(services: Services, request, body):
    if not body.get("title"):
        return _error(400, "title is required")
    scan = services.history.add(
        mode=body.get("mode", "screen"),
        title=body["title"],
        subtitle=body.get("subtitle", ""),
        engine=body.get("engine", ""),
        confidence=body.get("confidence", ""),
        severity=body.get("severity", ""),
        payload=body.get("payload") or {},
    )
    return {"scan": scan}


@route("DELETE", r"^/api/history/(?P<scan_id>\d+)$")
def api_history_delete(services: Services, request, body, scan_id: str = ""):
    return {"deleted": services.history.delete(int(scan_id))}


@route("DELETE", r"^/api/history$")
def api_history_clear(services: Services, request, body):
    return {"deleted": services.history.clear()}


@route("POST", r"^/api/handoff$")
def api_handoff(services: Services, request, body):
    result = body.get("result") or {}
    if not result:
        return _error(400, "result is required")
    bundle = handoff_mod.build_bundle(
        mode=body.get("mode", "screen"),
        title=body.get("title") or "NETRA scan",
        result=result,
        source_text=body.get("source_text", ""),
        descriptor=body.get("descriptor"),
    )
    response = {"markdown": bundle["markdown"], "patch": bundle["patch"]}
    transports = body.get("transports") or ["office-kit", "qr"]
    if "office-kit" in transports:
        try:
            response["office_kit"] = handoff_mod.write_bundle(bundle, services.config.handoff_dir)
        except OSError as exc:
            response["office_kit"] = {"error": str(exc), "directory": str(services.config.handoff_dir)}
    if "qr" in transports:
        try:
            response["qr"] = handoff_mod.build_qr(bundle, module=int(body.get("qr_module", 4)))
        except Exception as exc:
            response["qr"] = {"error": str(exc)}
    return response


# --- model streaming --------------------------------------------------------

def _model_stream(services: Services, messages, rules: dict, mode: str, extra: dict | None = None):
    """Return an SSE generator that streams the model and always lands somewhere.

    The contract with the frontend: `rules` arrives immediately so there is an
    answer on screen within milliseconds, `token` events stream the model's
    reasoning as it generates, and exactly one `result` event closes the
    exchange — carrying the model's parsed answer if it produced one, or the
    rule engine's if it did not. `engine` on that result says which, and the UI
    prints it.
    """

    def generate():
        yield _sse("rules", {"result": rules, **(extra or {})})
        collected: list[str] = []
        try:
            egress.record_loopback()
            stats = None
            for kind, value in services.llm.stream_chat(messages):
                if kind == "token":
                    collected.append(value)
                    yield _sse("token", {"text": value})
                else:
                    stats = value
            raw = "".join(collected)
            parsed, repairs = extract_json(raw)
            if parsed:
                parsed["engine"] = "model"
                # Fill anything the model left out from the rule engine's answer
                # rather than from a blind default. Measured against Qwen3 1.7B
                # at Q4_K_M the schema holds on every field almost every time,
                # but "almost" over a three-minute demo is not a plan, and a
                # card missing its confidence line is a card that has quietly
                # stopped reporting uncertainty.
                filled = _complete_schema(parsed, rules, mode)
                if filled:
                    yield _sse("note", {"filled_fields": filled})
                yield _sse("result", {
                    "result": parsed,
                    "engine": "model",
                    "repairs": repairs,
                    "stats": stats.to_dict() if stats else {},
                    "raw_chars": len(raw),
                    **(extra or {}),
                })
            else:
                yield _sse("result", {
                    "result": rules,
                    "engine": "rules",
                    "reason": "model output could not be parsed as JSON",
                    "repairs": repairs,
                    "stats": stats.to_dict() if stats else {},
                    "raw_preview": raw[:400],
                    **(extra or {}),
                })
        except LlmUnavailable as exc:
            yield _sse("result", {"result": rules, "engine": "rules",
                                  "reason": f"llama-server unavailable: {exc}", **(extra or {})})
        except Exception as exc:  # never leave the UI waiting on a dead stream
            yield _sse("result", {"result": rules, "engine": "rules",
                                  "reason": f"{exc.__class__.__name__}: {exc}", **(extra or {})})
        yield _sse("done", {"at": time.time()})

    return generate


# Fields the UI depends on being present, per mode.
_REQUIRED_FIELDS = {
    "screen": ("summary", "cause", "checks", "patch", "confidence", "language"),
    "signal": ("state", "device", "severity", "meaning", "next_actions", "confidence"),
}


def _complete_schema(parsed: dict, rules: dict, mode: str) -> list:
    """Backfill missing keys from the rule engine. Returns what was filled."""
    filled = []
    for field in _REQUIRED_FIELDS.get(mode, ()):
        value = parsed.get(field)
        if value in (None, "", [], {}):
            fallback_value = rules.get(field)
            if fallback_value not in (None, "", [], {}):
                parsed[field] = fallback_value
                filled.append(field)
            elif field == "confidence":
                parsed[field] = "medium"
                filled.append(field)
    return filled


def _sse(event: str, data: dict) -> bytes:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n".encode("utf-8")


def _resolution(candidates: list) -> str:
    if not candidates:
        return "unknown"
    top = candidates[0]
    if top["verdict"] != "match":
        return "unknown"
    runner_up = candidates[1]["score"] if len(candidates) > 1 else 0.0
    return "confident" if top["score"] - runner_up >= 0.15 else "ambiguous"


def _error(status: int, message: str) -> dict:
    return {"__status": status, "error": message}


# --- request handling -------------------------------------------------------

class Handler(BaseHTTPRequestHandler):
    server_version = f"NETRA/{__version__}"
    protocol_version = "HTTP/1.1"
    services: Services = None  # injected on the server instance

    def do_GET(self):
        self._dispatch("GET")

    def do_POST(self):
        self._dispatch("POST")

    def do_DELETE(self):
        self._dispatch("DELETE")

    def do_HEAD(self):
        self._dispatch("GET", head_only=True)

    def _dispatch(self, method: str, head_only: bool = False):
        path = urlparse(self.path).path
        for route_method, pattern, name in ROUTES:
            if route_method != method:
                continue
            match = re.match(pattern, path)
            if not match:
                continue
            handler = globals()["_HANDLERS"][name]
            try:
                body = self._read_json() if method in ("POST", "PUT") else {}
            except ValueError as exc:
                return self._send_json(400, {"error": f"invalid JSON body: {exc}"})
            try:
                result = handler(self.services, self, body, **match.groupdict())
            except Exception:
                traceback.print_exc()
                return self._send_json(500, {"error": "internal error — see the server log"})
            if callable(result):
                return self._send_sse(result)
            status = result.pop("__status", 200) if isinstance(result, dict) else 200
            return self._send_json(status, result)
        if method == "GET":
            return self._send_static(path, head_only=head_only)
        self._send_json(404, {"error": f"no route for {method} {path}"})

    # -- responses ----------------------------------------------------------

    def _read_json(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if not length:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def _base_headers(self):
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("Permissions-Policy", "camera=(self), microphone=(), geolocation=()")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")

    def _send_json(self, status: int, payload: dict):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self._base_headers()
        self.end_headers()
        self.wfile.write(body)

    def _send_sse(self, generator):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "keep-alive")
        self.send_header("X-Accel-Buffering", "no")
        self._base_headers()
        self.end_headers()
        try:
            for chunk in generator():
                self.wfile.write(chunk)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass  # the page navigated away mid-stream; nothing to clean up

    def _send_static(self, path: str, head_only: bool = False):
        web_dir = self.services.config.web_dir
        relative = path.lstrip("/") or "index.html"
        target = (web_dir / relative).resolve()
        try:
            target.relative_to(web_dir.resolve())
        except ValueError:
            return self._send_json(403, {"error": "path outside the web root"})
        if target.is_dir():
            target = target / "index.html"
        if not target.is_file():
            if not relative.startswith(("api/", "vendor/")) and "." not in relative:
                target = web_dir / "index.html"  # SPA deep links
            else:
                return self._send_json(404, {"error": f"not found: /{relative}"})

        data = target.read_bytes()
        content_type = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        if content_type.startswith("text/") or content_type in (
            "application/javascript", "text/javascript", "application/json",
            "application/manifest+json", "image/svg+xml",
        ):
            content_type += "; charset=utf-8"
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        # The vendored WASM and language data never change; everything else is
        # revalidated so an edit in Termux shows up on the next pull-to-refresh.
        immutable = "/vendor/" in f"/{relative}"
        self.send_header("Cache-Control",
                         "public, max-age=31536000, immutable" if immutable else "no-cache")
        self._base_headers()
        self.end_headers()
        if not head_only:
            self.wfile.write(data)

    def log_message(self, fmt, *args):
        if "/api/" in (self.path or "") or self.command != "GET":
            print(f"  {self.command} {self.path} -> {args[1] if len(args) > 1 else ''}")


def build_server(config: Config) -> ThreadingHTTPServer:
    services = Services(config)
    handler = type("BoundHandler", (Handler,), {"services": services})
    server = ThreadingHTTPServer((config.host, config.port), handler)
    server.daemon_threads = True
    server.services = services
    return server
