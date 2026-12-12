"""Chronicle configuration: archive location and default structure.

The archive is a plain folder of Markdown files (Obsidian-compatible).
Its location is controlled by the CHRONICLE_ARCHIVE environment variable
and defaults to ~/Chronicle.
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
