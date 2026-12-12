"""Markdown archive operations: notes, daily notes, wikilinks, backlinks, search.

All public functions take an explicit archive root so they are easy to test.
Original Markdown files are the source of truth: nothing here rewrites user
content except explicit note renames, which update wikilinks across the
archive so they keep resolving (spec §4.5).
"""
from __future__ import annotations

import re
from datetime import date, datetime
from pathlib import Path

import yaml

from .config import DEFAULT_FOLDERS

WIKILINK_RE = re.compile(r"\[\[([^\[\]|]+?)(?:\|([^\[\]]+?))?\]\]")
FRONTMATTER_RE = re.compile(r"\A---[ \t]*\n(.*?)\n---[ \t]*\n?", re.DOTALL)
SYSTEM_PREFIX = "System/"


class _PlainStrLoader(yaml.SafeLoader):
    """A SafeLoader that keeps date-like scalars as plain strings.

    Chronicle treats all frontmatter values as strings; parsing
    ``2026-12-12`` into a datetime.date would change how values are
    re-serialised and compared.
    """


_PlainStrLoader.yaml_implicit_resolvers = {
    key: [(tag, regexp) for tag, regexp in values if tag != "tag:yaml.org,2002:timestamp"]
    for key, values in yaml.SafeLoader.yaml_implicit_resolvers.items()
}


# ---------------------------------------------------------------------------
# Paths and archive structure


def safe_join(root: Path, rel_path: str) -> Path:
    """Join *rel_path* onto *root*, refusing paths that escape the archive."""
    rel = rel_path.strip().replace("\\", "/").lstrip("/")
    candidate = (root / rel).resolve()
    try:
        candidate.relative_to(root)
    except ValueError:
        raise ValueError(f"path escapes the archive: {rel_path!r}") from None
    return candidate


def init_archive(root: Path) -> None:
    """Create the standard folder skeleton if missing (idempotent)."""
    root.mkdir(parents=True, exist_ok=True)
    for folder in DEFAULT_FOLDERS:
        (root / folder).mkdir(parents=True, exist_ok=True)
    today = datetime.now().date().isoformat()
    _ensure_file(
        root / "Inbox" / "Quick Entries.md",
        "---\ntype: index\n---\n\n# Quick Entries\n",
    )
    _ensure_file(
        root / "Inbox" / "Retrospective Memories.md",
        "---\ntype: index\n---\n\n# Retrospective Memories\n\n"
        "Memories whose dates are unknown or approximate. Give each memory its\n"
        "own note in this folder using metadata like:\n\n"
        "```yaml\ntype: retrospective\nevent_date: null\ndate_precision: unknown\n"
        f"recorded_at: {today}\n```\n\n"
        "Retrospective notes are never forced into the chronological diary.\n",
    )


def _ensure_file(path: Path, content: str) -> None:
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")


# ---------------------------------------------------------------------------
# Frontmatter handling


def parse_note(text: str) -> tuple[dict, str]:
    """Split a note into (frontmatter dict, body); missing frontmatter -> ({}, text)."""
    match = FRONTMATTER_RE.match(text)
    if not match:
        return {}, text
    try:
        meta = yaml.load(match.group(1), Loader=_PlainStrLoader) or {}
    except yaml.YAMLError:
        return {}, text
    if not isinstance(meta, dict):
        return {}, text
    return meta, text[match.end():]


def _dump_note(meta: dict, body: str) -> str:
    frontmatter = yaml.safe_dump(
        meta, sort_keys=False, allow_unicode=True, default_flow_style=False
    ).strip()
    return f"---\n{frontmatter}\n---\n\n{body}"


def _patch_updated(content: str, now: str) -> str:
    """Set the ``updated:`` frontmatter line without touching anything else.

    The user's original frontmatter text is preserved byte-for-byte apart
    from the single managed line (spec §1.2 principle 4: non-destructive).
    """
    match = FRONTMATTER_RE.match(content)
    if not match:
        return f"---\nupdated: {now}\n---\n\n{content}"
    block = match.group(1)
    if re.search(r"^updated:", block, re.MULTILINE):
        new_block = re.sub(r"^updated:.*$", f"updated: {now}", block, flags=re.MULTILINE)
    else:
        new_block = block.rstrip("\n") + f"\nupdated: {now}"
    return content[: match.start(1)] + new_block + content[match.end(1):]


# ---------------------------------------------------------------------------
# Daily notes (spec §4.2)


def daily_note_relpath(day: date) -> str:
    return f"Daily/{day.year}/{day.month:02d}/{day.isoformat()}.md"


def daily_title(day: date) -> str:
    return f"{day.strftime('%A')}, {day.day} {day.strftime('%B %Y')}"


def ensure_daily_note(root: Path, day: date) -> str:
    """Return the daily note's relative path, creating it from the template if missing."""
    rel = daily_note_relpath(day)
    path = safe_join(root, rel)
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        now = datetime.now().isoformat(timespec="seconds")
        content = (
            "---\n"
            f"id: {day.strftime('%Y%m%d')}\n"
            "type: daily\n"
            f"date: {day.isoformat()}\n"
            f"created: {now}\n"
            "---\n\n"
            f"# {daily_title(day)}\n\n"
        )
        path.write_text(content, encoding="utf-8")
    return rel


# ---------------------------------------------------------------------------
# Listing and reading


def _iter_markdown(root: Path):
    for path in sorted(root.rglob("*.md")):
        rel = path.relative_to(root).as_posix()
        if rel.startswith(SYSTEM_PREFIX):
            continue
        yield path, rel


def _as_list(value) -> list[str]:
    if value is None:
        return []
    if isinstance(value, list):
        return [str(item) for item in value]
    return [part.strip() for part in str(value).split(",") if part.strip()]


def note_title(rel: str, meta: dict, body: str) -> str:
    heading = re.search(r"^#\s+(.+?)\s*$", body, re.MULTILINE)
    if heading:
        return heading.group(1)
    aliases = _as_list(meta.get("aliases"))
    if aliases:
        return aliases[0]
    return Path(rel).stem


def default_type(rel: str) -> str:
    return Path(rel).parts[0].lower() if Path(rel).parts else "note"


def list_notes(root: Path) -> list[dict]:
    notes = []
    for path, rel in _iter_markdown(root):
        meta, body = parse_note(path.read_text(encoding="utf-8"))
        notes.append(
            {
                "path": rel,
                "title": note_title(rel, meta, body),
                "type": str(meta.get("type") or default_type(rel)),
                "date": str(meta.get("date", "")),
                "created": str(meta.get("created", "")),
                "updated": str(meta.get("updated", "")),
                "tags": _as_list(meta.get("tags")),
                "aliases": _as_list(meta.get("aliases")),
            }
        )
    return notes


def folder_tree(root: Path) -> dict:
    """Nested folder structure: {name, path, children: {name: node}, notes: [...]}."""
    root_node: dict = {"name": "", "path": "", "children": {}, "notes": []}
    for info in list_notes(root):
        node = root_node
        parts = Path(info["path"]).parts
        prefix = ""
        for part in parts[:-1]:
            prefix = f"{prefix}/{part}" if prefix else part
            node = node["children"].setdefault(
                part, {"name": part, "path": prefix, "children": {}, "notes": []}
            )
        node["notes"].append(info)
    return root_node


def read_note(root: Path, rel: str) -> dict:
    path = safe_join(root, rel)
    if path.suffix.lower() != ".md" or not path.is_file():
        raise FileNotFoundError(f"note not found: {rel}")
    content = path.read_text(encoding="utf-8")
    meta, body = parse_note(content)
    return {
        "path": path.relative_to(root).as_posix(),
        "content": content,
        "meta": meta,
        "title": note_title(rel, meta, body),
        "backlinks": backlinks(root, rel),
    }


def write_note(root: Path, rel: str, content: str) -> dict:
    path = safe_join(root, rel)
    if path.suffix.lower() != ".md":
        raise ValueError("only .md notes are supported")
    if not path.exists():
        raise FileNotFoundError(f"note not found: {rel}")
    now = datetime.now().isoformat(timespec="seconds")
    path.write_text(_patch_updated(content, now), encoding="utf-8")
    return {"path": rel, "updated": now}


def create_note(
    root: Path, rel: str, content: str = "", meta: dict | None = None
) -> dict:
    """Create a note with default frontmatter plus any caller-supplied properties.

    Extra ``meta`` keys (e.g. aliases, tags, event_date) are merged over the
    defaults; caller values win.
    """
    path = safe_join(root, rel)
    if path.suffix.lower() != ".md":
        raise ValueError("only .md notes are supported")
    if path.exists():
        raise FileExistsError(f"note already exists: {rel}")
    path.parent.mkdir(parents=True, exist_ok=True)
    now = datetime.now().isoformat(timespec="seconds")
    stem = Path(rel).stem
    note_id = re.sub(r"[^A-Za-z0-9]+", "-", stem).strip("-").lower()
    if not note_id:
        note_id = now.strftime("%Y%m%d%H%M%S")
    frontmatter: dict = {
        "id": note_id,
        "type": default_type(rel),
        "created": now,
        "updated": now,
    }
    frontmatter.update(meta or {})
    body = content if content.endswith("\n") or not content else content + "\n"
    path.write_text(_dump_note(frontmatter, body), encoding="utf-8")
    return {"path": rel, "id": frontmatter["id"]}


# ---------------------------------------------------------------------------
# Wikilinks, backlinks and renames (spec §4.5)


def _norm_target(target: str) -> str:
    target = target.strip().replace("\\", "/")
    if target.lower().endswith(".md"):
        target = target[:-3]
    return target


def _build_index(root: Path) -> dict:
    by_path: set[str] = set()
    by_name: dict[str, list[str]] = {}
    by_alias: dict[str, str] = {}
    for path, rel in _iter_markdown(root):
        norm = _norm_target(rel)
        by_path.add(norm)
        by_name.setdefault(Path(norm).name, []).append(norm)
        meta, _ = parse_note(path.read_text(encoding="utf-8"))
        for alias in _as_list(meta.get("aliases")):
            by_alias.setdefault(alias, norm)
    return {"by_path": by_path, "by_name": by_name, "by_alias": by_alias}


def _resolve(root: Path, target: str, index: dict | None = None) -> str | None:
    """Resolve a wikilink target to a canonical note path (no .md), or None.

    Resolution order: exact path, alias, then unique bare name.
    Bare names that match several notes stay unresolved (broken) to avoid
    silently linking to the wrong note.
    """
    norm = _norm_target(target)
    if index is None:
        index = _build_index(root)
    if norm in index["by_path"]:
        return norm
    if norm in index["by_alias"]:
        return index["by_alias"][norm]
    matches = index["by_name"].get(Path(norm).name, [])
    if len(matches) == 1:
        return matches[0]
    return None


def _snippet(text: str, start: int, end: int, radius: int = 48) -> str:
    lo = max(0, start - radius)
    hi = min(len(text), end + radius)
    fragment = text[lo:hi].replace("\n", " ")
    prefix = "…" if lo > 0 else ""
    suffix = "…" if hi < len(text) else ""
    return f"{prefix}{fragment}{suffix}".strip()


def backlinks(root: Path, rel: str) -> list[dict]:
    target = _norm_target(rel)
    index = _build_index(root)
    results = []
    for path, source_rel in _iter_markdown(root):
        if _norm_target(source_rel) == target:
            continue
        text = path.read_text(encoding="utf-8")
        meta, body = parse_note(text)
        contexts = []
        for match in WIKILINK_RE.finditer(text):
            if _resolve(root, match.group(1), index) == target:
                contexts.append(_snippet(text, match.start(), match.end()))
        if contexts:
            results.append(
                {
                    "path": source_rel,
                    "title": note_title(source_rel, meta, body),
                    "contexts": contexts[:3],
                }
            )
    return results


def broken_links(root: Path) -> list[dict]:
    index = _build_index(root)
    broken = []
    for _path, rel in _iter_markdown(root):
        text = _path.read_text(encoding="utf-8")
        for match in WIKILINK_RE.finditer(text):
            if _resolve(root, match.group(1), index) is None:
                broken.append({"source": rel, "target": match.group(1).strip()})
    return broken


def rename_note(root: Path, old_rel: str, new_rel: str) -> dict:
    old = safe_join(root, old_rel)
    new = safe_join(root, new_rel)
    if not old.is_file():
        raise FileNotFoundError(f"note not found: {old_rel}")
    if new.exists():
        raise FileExistsError(f"destination already exists: {new_rel}")
    new.parent.mkdir(parents=True, exist_ok=True)
    old.rename(new)
    updated = _update_links_after_rename(root, old_rel, new_rel)
    return {"path": new_rel, "notes_with_updated_links": updated}


def _update_links_after_rename(root: Path, old_rel: str, new_rel: str) -> int:
    old_target = _norm_target(old_rel)
    new_target = _norm_target(new_rel)
    old_name = Path(old_target).name
    new_name = Path(new_target).name

    paths = list(_iter_markdown(root))
    name_counts: dict[str, int] = {}
    for _path, rel in paths:
        name_counts[Path(rel).stem] = name_counts.get(Path(rel).stem, 0) + 1
    # Bare [[Name]] links can only be auto-updated if the name stays unique.
    bare_links_safe = name_counts.get(new_name, 0) == 1

    changed_notes = 0
    for path, _rel in paths:
        text = path.read_text(encoding="utf-8")
        touched = False

        def replace(match: re.Match) -> str:
            nonlocal touched
            target, alias = match.group(1), match.group(2)
            norm = _norm_target(target)
            if norm == old_target:
                touched = True
                return f"[[{new_target}{f'|{alias}' if alias else ''}]]"
            if bare_links_safe and norm == old_name:
                touched = True
                return f"[[{new_name}{f'|{alias}' if alias else ''}]]"
            return match.group(0)

        new_text = WIKILINK_RE.sub(replace, text)
        if touched:
            path.write_text(new_text, encoding="utf-8")
            changed_notes += 1
    return changed_notes


# ---------------------------------------------------------------------------
# Quick capture (spec §5.4) and plain-text search


def quick_capture(root: Path, text: str, destination: str | None = None) -> dict:
    entry_text = text.strip()
    if not entry_text:
        raise ValueError("quick capture text is empty")
    now = datetime.now()
    if destination:
        path = safe_join(root, destination)
        if not path.is_file():
            raise FileNotFoundError(f"destination note not found: {destination}")
        rel = path.relative_to(root).as_posix()
    else:
        rel = ensure_daily_note(root, now.date())
        path = safe_join(root, rel)
    existing = path.read_text(encoding="utf-8")
    if existing and not existing.endswith("\n"):
        existing += "\n"
    path.write_text(
        existing + f"\n- {now.strftime('%H:%M')} — {entry_text}\n", encoding="utf-8"
    )
    return {"path": rel, "appended": entry_text}


def search_notes(root: Path, query: str, limit: int = 50) -> list[dict]:
    needle = query.strip().lower()
    if not needle:
        return []
    results = []
    for path, rel in _iter_markdown(root):
        text = path.read_text(encoding="utf-8")
        position = text.lower().find(needle)
        if position == -1:
            continue
        meta, body = parse_note(text)
        results.append(
            {
                "path": rel,
                "title": note_title(rel, meta, body),
                "snippet": _snippet(text, position, position + len(needle)),
            }
        )
        if len(results) >= limit:
            break
    return results
