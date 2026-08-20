"""Client for llama-server (llama.cpp), over loopback only.

Streaming is not decoration here. Time-to-first-token on a 3B Q4_K_M is
seconds, and a demo that shows nothing for four seconds reads as a hang. It
also gives the offline proof panel real numbers to display — tokens per second
measured on this device, this run, not quoted from a benchmark table.

Every request goes to 127.0.0.1. `assert_loopback` enforces that: the one
claim NETRA makes that must never be quietly false is that nothing leaves the
phone, so the code refuses a non-loopback model endpoint outright.
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field

LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1", "[::1]", "0.0.0.0"}


class LlmUnavailable(RuntimeError):
    """llama-server is not reachable. The caller falls back to the rule engine."""


class NonLoopbackEndpoint(ValueError):
    """A model endpoint outside the phone was configured. Refused, not warned about."""


def assert_loopback(url: str) -> None:
    host = urllib.parse.urlparse(url).hostname or ""
    if host not in LOOPBACK_HOSTS:
        raise NonLoopbackEndpoint(
            f"model endpoint '{url}' is not loopback. NETRA only talks to a model on this device."
        )


@dataclass
class GenerationStats:
    ttft_ms: float = 0.0
    total_ms: float = 0.0
    tokens: int = 0
    tokens_per_second: float = 0.0
    model: str = ""
    stopped_early: bool = False
    error: str = ""

    def to_dict(self) -> dict:
        return {
            "ttft_ms": round(self.ttft_ms, 1),
            "total_ms": round(self.total_ms, 1),
            "tokens": self.tokens,
            "tokens_per_second": round(self.tokens_per_second, 2),
            "model": self.model,
            "stopped_early": self.stopped_early,
            "error": self.error,
        }


@dataclass
class ModelInfo:
    available: bool = False
    model: str = ""
    quantisation: str = ""
    parameters: str = ""
    context: int = 0
    endpoint: str = ""
    detail: str = ""
    extra: dict = field(default_factory=dict)

    def to_dict(self) -> dict:
        return {
            "available": self.available,
            "model": self.model,
            "quantisation": self.quantisation,
            "parameters": self.parameters,
            "context": self.context,
            "endpoint": self.endpoint,
            "detail": self.detail,
            **self.extra,
        }


class LlamaClient:
    def __init__(self, base_url: str, timeout: float = 90.0, model_alias: str = ""):
        assert_loopback(base_url)
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self.model_alias = model_alias
        self._info_cache: ModelInfo | None = None
        self._info_checked_at = 0.0

    # -- introspection ------------------------------------------------------

    def info(self, max_age: float = 5.0) -> ModelInfo:
        """Model identity for the proof panel. Cached briefly; polled often."""
        now = time.monotonic()
        if self._info_cache and now - self._info_checked_at < max_age:
            return self._info_cache
        info = ModelInfo(endpoint=self.base_url)
        try:
            props = self._get_json("/props", timeout=2.5)
            settings = props.get("default_generation_settings", {}) or {}
            model_path = props.get("model_path") or settings.get("model") or ""
            info.available = True
            info.model = _basename(model_path) or props.get("model_alias") or "unknown"
            info.quantisation = _quantisation_from_name(info.model)
            info.parameters = _parameters_from_name(info.model)
            info.context = int(settings.get("n_ctx") or props.get("n_ctx") or 0)
            info.detail = "llama.cpp server on loopback"
            if props.get("build_info"):
                info.extra["build"] = props["build_info"]
        except Exception as exc:
            try:
                # OpenAI-compatible servers that are not llama.cpp — ollama, and
                # llama-swap style front ends — have no /props but do list
                # models. Worth probing: it is what makes the local-model
                # validation harness work against whatever is actually running.
                models = self._get_json("/v1/models", timeout=2.5)
                entries = models.get("data") or []
                if entries:
                    info.available = True
                    info.model = entries[0].get("id", "unknown")
                    info.quantisation = _quantisation_from_name(info.model)
                    info.parameters = _parameters_from_name(info.model)
                    info.detail = "OpenAI-compatible server on loopback"
                    self._info_cache = info
                    self._info_checked_at = now
                    return info
            except Exception:
                pass
            try:  # older builds expose /health but not /props
                health = self._get_json("/health", timeout=2.0)
                info.available = health.get("status") in ("ok", "loading model", None)
                info.model = "unknown (server up, /props unavailable)"
                info.detail = str(health.get("status", ""))
            except Exception:
                info.available = False
                info.detail = _short_error(exc)
        self._info_cache = info
        self._info_checked_at = now
        return info

    # -- generation ---------------------------------------------------------

    def stream_chat(self, messages: list[dict], temperature: float = 0.2,
                    max_tokens: int = 640, stop: list | None = None,
                    thinking: bool = False):
        """Yield ('token', text) as they arrive, then ('stats', GenerationStats).

        Raises LlmUnavailable before yielding anything if the server is not
        there, so the caller can fall back cleanly rather than mid-answer.
        """
        payload = {
            "messages": messages,
            "temperature": temperature,
            "max_tokens": max_tokens,
            "stream": True,
            "cache_prompt": True,
            # llama-server serves one model and ignores this field; ollama and
            # other OpenAI-compatible servers reject the request outright
            # without it ("model is required"). Sending it costs nothing and is
            # the difference between the model answering and a silent fallback
            # to the rule engine.
            "model": self.model_alias or self.info().model or "netra",
        }
        if not thinking:
            # Qwen3 reasons before it answers, and on a phone that reasoning is
            # the single largest cost in the request. Measured on a Redmi 13C
            # with Qwen3-1.7B-Q4_K_M: thinking on produced 1090 characters of
            # chain-of-thought, 394 generated tokens and a 91.8 s round trip;
            # thinking off produced the identical diagnosis and the identical
            # patch in 26.1 s. Three and a half times faster for no loss of
            # output quality, so it is off unless asked for.
            #
            # Servers that do not understand the field ignore it, and models
            # without a thinking mode are unaffected.
            payload["chat_template_kwargs"] = {"enable_thinking": False}
        if stop:
            payload["stop"] = stop
        request = urllib.request.Request(
            f"{self.base_url}/v1/chat/completions",
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json", "Accept": "text/event-stream"},
            method="POST",
        )
        started = time.monotonic()
        stats = GenerationStats(model=self.info().model)
        first_token_at = None
        try:
            response = urllib.request.urlopen(request, timeout=self.timeout)
        except (urllib.error.URLError, OSError) as exc:
            raise LlmUnavailable(_short_error(exc)) from exc

        with response:
            for raw in response:
                line = raw.decode("utf-8", "replace").strip()
                if not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if data == "[DONE]":
                    break
                try:
                    chunk = json.loads(data)
                except ValueError:
                    continue
                choices = chunk.get("choices") or []
                if not choices:
                    continue
                choice = choices[0]
                delta = (choice.get("delta") or {}).get("content") or ""
                if delta:
                    if first_token_at is None:
                        first_token_at = time.monotonic()
                        stats.ttft_ms = (first_token_at - started) * 1000
                    stats.tokens += 1
                    yield "token", delta
                if choice.get("finish_reason") == "length":
                    stats.stopped_early = True

        stats.total_ms = (time.monotonic() - started) * 1000
        generation_seconds = (stats.total_ms - stats.ttft_ms) / 1000
        if generation_seconds > 0 and stats.tokens > 1:
            stats.tokens_per_second = (stats.tokens - 1) / generation_seconds
        yield "stats", stats

    def complete(self, messages: list[dict], **kwargs) -> tuple[str, GenerationStats]:
        """Non-streaming convenience wrapper over `stream_chat`."""
        parts: list[str] = []
        stats = GenerationStats()
        for kind, value in self.stream_chat(messages, **kwargs):
            if kind == "token":
                parts.append(value)
            else:
                stats = value
        return "".join(parts), stats

    # -- plumbing -----------------------------------------------------------

    def _get_json(self, path: str, timeout: float) -> dict:
        request = urllib.request.Request(f"{self.base_url}{path}", method="GET")
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return json.loads(response.read().decode("utf-8"))


def _basename(path: str) -> str:
    return path.replace("\\", "/").rstrip("/").split("/")[-1] if path else ""


def _quantisation_from_name(name: str) -> str:
    upper = name.upper()
    for tag in ("Q2_K", "Q3_K_S", "Q3_K_M", "Q3_K_L", "Q4_0", "Q4_K_S", "Q4_K_M",
                "Q5_K_S", "Q5_K_M", "Q6_K", "Q8_0", "F16", "BF16", "IQ4_XS", "IQ3_M"):
        if tag in upper:
            return tag
    return ""


def _parameters_from_name(name: str) -> str:
    import re

    match = re.search(r"(\d+(?:\.\d+)?)\s*[Bb](?![\w])", name)
    return f"{match.group(1)}B" if match else ""


def _short_error(exc: Exception) -> str:
    text = str(getattr(exc, "reason", exc)) or exc.__class__.__name__
    return text[:160]
