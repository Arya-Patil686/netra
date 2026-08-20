"""Runtime configuration, resolved once at startup and passed down explicitly."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


@dataclass
class Config:
    host: str = "127.0.0.1"
    port: int = 8080
    llama_url: str = "http://127.0.0.1:8081"
    model_alias: str = ""
    web_dir: Path = field(default_factory=lambda: ROOT / "web")
    profiles_dir: Path = field(default_factory=lambda: ROOT / "profiles")
    data_dir: Path = field(default_factory=lambda: ROOT / ".netra")
    handoff_dir: Path = field(default_factory=lambda: Path.home() / "NETRA-Handoff")
    llm_timeout: float = 90.0
    # With no llama-server reachable, the diagnosis falls back to the rule
    # engine in server/fallback.py instead of failing the request. The UI
    # always labels which one answered.
    allow_fallback: bool = True

    @property
    def db_path(self) -> Path:
        return self.data_dir / "history.db"

    @classmethod
    def from_env(cls) -> "Config":
        cfg = cls()
        cfg.host = os.environ.get("NETRA_HOST", cfg.host)
        cfg.port = int(os.environ.get("NETRA_PORT", cfg.port))
        cfg.llama_url = os.environ.get("NETRA_LLAMA_URL", cfg.llama_url).rstrip("/")
        cfg.model_alias = os.environ.get("NETRA_MODEL_ALIAS", cfg.model_alias)
        if os.environ.get("NETRA_HANDOFF_DIR"):
            cfg.handoff_dir = Path(os.environ["NETRA_HANDOFF_DIR"]).expanduser()
        if os.environ.get("NETRA_DATA_DIR"):
            cfg.data_dir = Path(os.environ["NETRA_DATA_DIR"]).expanduser()
        return cfg
