"""Chronicle configuration: archive location, CORS policy, default structure.

The archive is a plain folder of Markdown files (Obsidian-compatible).
Its location is controlled by the CHRONICLE_ARCHIVE environment variable
and defaults to ~/Chronicle.

Allowed CORS origins are controlled by CHRONICLE_CORS_ORIGINS (comma-
separated). During development the Vite dev server origins are allowed by
default; once the frontend is deployed separately (e.g. Netlify), its HTTPS
origin must be listed there (spec v1.1 §3.2–3.3).
"""
from __future__ import annotations

import json
import os
from pathlib import Path

APP_NAME = "Chronicle"

# Default archive structure (spec §4.1). The structure is configurable:
# these folders are created on first run and are not required to exist.
DEFAULT_FOLDERS: list[str] = [
    "Daily",
    "Inbox",
    "People",
    "Ideas/Active",
    "Ideas/Incubating",
    "Ideas/Archived",
    "Projects",
    "Activities",
    "Places",
    "Events",
    "Attachments/Photos",
    "Attachments/Documents",
    "Attachments/Other",
    "System/Settings",
    "System/Index",
    "System/Logs",
]


def archive_root() -> Path:
    """Resolve the archive root: $CHRONICLE_ARCHIVE or ~/Chronicle."""
    env = os.environ.get("CHRONICLE_ARCHIVE")
    root = Path(env).expanduser() if env else Path.home() / "Chronicle"
    return root.resolve()


def cors_origins() -> list[str]:
    """Allowed CORS origins: $CHRONICLE_CORS_ORIGINS or local dev defaults.

    Origins are comma-separated, e.g.
    CHRONICLE_CORS_ORIGINS="https://chronicle.netlify.app". An explicit
    list (never "*") because the API sends/receives credentials.
    """
    raw = os.environ.get("CHRONICLE_CORS_ORIGINS", "").strip()
    origins = [origin.strip() for origin in raw.split(",") if origin.strip()]
    if origins:
        return origins
    return ["http://localhost:5173", "http://127.0.0.1:5173"]


def import_max_bytes() -> int:
    """Upload cap for bulk photo imports (Takeout zips).

    $CHRONICLE_IMPORT_MAX_BYTES, default 2 GiB. Independent of the 50 MB
    single-attachment cap: a historical Takeout can be a single multi-GB
    zip, and the import streams to disk instead of memory.
    """
    raw = os.environ.get("CHRONICLE_IMPORT_MAX_BYTES")
    try:
        return max(0, int(raw)) if raw else 2 * 1024 * 1024 * 1024
    except ValueError:
        return 2 * 1024 * 1024 * 1024


def retriever_name() -> str:
    """Active retriever (spec §6.2, §10 Phase 3).

    $CHRONICLE_RETRIEVER: ``bm25`` (default, ranked lexical retrieval) or
    ``substring`` (the Phase 1 baseline, kept for evaluation comparison).
    Unknown values fall back to ``bm25``.
    """
    name = os.environ.get("CHRONICLE_RETRIEVER", "bm25").strip().lower()
    return name if name in {"bm25", "substring"} else "bm25"


def embedding_model() -> str:
    """Embedding model for the semantic index, when one is deployed.

    $CHRONICLE_EMBEDDING_MODEL (spec §6.2). Empty means lexical-only
    retrieval. Known values for Phase 2 benchmarking: ``khoj-default``,
    ``qwen3-embedding-0.6b``, ``baai/bge-m3`` — free-form because the
    final model names come from the Khoj-side configuration. Changing the
    value invalidates the retrieval index (re-index on model change).
    """
    return os.environ.get("CHRONICLE_EMBEDDING_MODEL", "").strip()


def settings_path(root: Path) -> Path:
    return root / "System" / "Settings" / "settings.json"


def load_settings(root: Path) -> dict:
    path = settings_path(root)
    if path.exists():
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            return {}
    return {}


def save_settings(root: Path, settings: dict) -> None:
    path = settings_path(root)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(settings, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
