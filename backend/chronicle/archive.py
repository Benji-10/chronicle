"""Markdown archive operations: notes, daily notes, wikilinks, backlinks.

All public functions take an explicit archive root so they are easy to test.
Original Markdown files are the source of truth: nothing here rewrites user
content except explicit note renames, which update wikilinks across the
archive so they keep resolving (spec §4.5).
"""
from __future__ import annotations

import mimetypes
import re
from datetime import date, datetime, timedelta
from pathlib import Path

import yaml

from .config import DEFAULT_FOLDERS

WIKILINK_RE = re.compile(r"\[\[([^\[\]|]+?)(?:\|([^\[\]]+?))?\]\]")
FRONTMATTER_RE = re.compile(r"\A---[ \t]*\n(.*?)\n---[ \t]*\n?", re.DOTALL)
SYSTEM_PREFIX = "System/"


class NoteConflict(Exception):
    """A save would overwrite a note changed elsewhere (spec §5.6)."""

    def __init__(self, rel: str):
        super().__init__(f"note was changed elsewhere while you were editing: {rel}")
        self.path = rel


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


HEADING_RE = re.compile(r"^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$")


def note_headings(body: str) -> list[str]:
    """ATX headings in order, skipping fenced code blocks.

    Powers the editor's ``[[Note#`` autocomplete and graph-friendly tooling:
    the heading text is the anchor Obsidian-style links use, so it is
    returned verbatim (no slug). Block identifiers (``^block-id``) are a
    link syntax, not a listing concern, and stay out of this list.
    """
    headings: list[str] = []
    fenced = False
    for line in body.splitlines():
        stripped = line.lstrip()
        if stripped.startswith("```") or stripped.startswith("~~~"):
            fenced = not fenced
            continue
        if fenced:
            continue
        match = HEADING_RE.match(line)
        if match:
            headings.append(match.group(2).strip())
    return headings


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
                "headings": note_headings(body),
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


def write_note(
    root: Path, rel: str, content: str, expected_updated: str | None = None
) -> dict:
    """Save *content*, unless the note changed under us since *expected_updated*.

    Concurrent edits to the same note must be surfaced, not silently
    overwritten (spec §5.6): callers pass the ``updated`` value they last
    loaded; a mismatch raises NoteConflict instead of writing. Passing
    ``None`` (the default) forces the save — used for the initial write and
    after the user explicitly chooses to keep their version.
    """
    path = safe_join(root, rel)
    if path.suffix.lower() != ".md":
        raise ValueError("only .md notes are supported")
    if not path.exists():
        raise FileNotFoundError(f"note not found: {rel}")
    if expected_updated is not None:
        meta, _ = parse_note(path.read_text(encoding="utf-8"))
        if str(meta.get("updated", "")) != expected_updated:
            raise NoteConflict(rel)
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


def split_target(target: str) -> tuple[str, str]:
    """Split a wikilink target into ``(note, anchor)`` at the first ``#``.

    Obsidian syntax (help.obsidian.md, "Internal links"): ``[[Note]]``,
    ``[[Note|alias]]``, ``[[Note#Heading]]`` — also nested ``#H1#H2`` and
    block references ``[[Note#^block-id]]``, for which the whole remainder
    after the first ``#`` is the anchor — and ``[[#Heading]]``, a heading of
    the *current* note (empty note part).
    """
    text = target.strip()
    if "#" not in text:
        return text, ""
    note, _, anchor = text.partition("#")
    return note, anchor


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


def _resolve(
    root: Path, target: str, index: dict | None = None, source: str | None = None
) -> str | None:
    """Resolve a wikilink target to a canonical note path (no .md), or None.

    Resolution order: exact path, alias, then unique bare name.
    Bare names that match several notes stay unresolved (broken) to avoid
    silently linking to the wrong note. Targets may carry an Obsidian-style
    anchor (``[[Note#Heading]]``, ``[[Note#^block]]``): only the note part
    resolves; ``[[#Heading]]`` resolves to *source*, the note holding the
    link, so same-note heading links never read as broken.
    """
    note_target, _anchor = split_target(target)
    if not note_target:
        return _norm_target(source) if source else None
    norm = _norm_target(note_target)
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
            if (
                _resolve(
                    root, match.group(1), index, source=_norm_target(source_rel)
                )
                == target
            ):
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
            if _resolve(root, match.group(1), index, source=_norm_target(rel)) is None:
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
            note_target, anchor = split_target(target)
            norm = _norm_target(note_target)
            suffix = (
                (f"#{anchor}" if anchor else "") + (f"|{alias}" if alias else "")
            )
            if norm == old_target:
                touched = True
                return f"[[{new_target}{suffix}]]"
            if bare_links_safe and norm == old_name:
                touched = True
                return f"[[{new_name}{suffix}]]"
            return match.group(0)

        new_text = WIKILINK_RE.sub(replace, text)
        if touched:
            path.write_text(new_text, encoding="utf-8")
            changed_notes += 1
    return changed_notes


# ---------------------------------------------------------------------------
# Quick capture (spec §5.4), search, and offline synchronisation (spec §5.6)


def _parse_client_date(value: str | None) -> date | None:
    if not value:
        return None
    try:
        return date.fromisoformat(value)
    except ValueError:
        return None


def quick_capture(
    root: Path,
    text: str,
    destination: str | None = None,
    client_date: str | None = None,
    client_time: str | None = None,
) -> dict:
    """Append a timestamped entry; conflict-free by design (spec §5.6).

    The "current day" is the *client* device's local date, not the server
    clock: quick captures queued offline carry their original date and time,
    which are honoured here. Malformed values fall back to the server clock.
    """
    entry_text = text.strip()
    if not entry_text:
        raise ValueError("quick capture text is empty")
    now = datetime.now()
    day = _parse_client_date(client_date) or now.date()
    stamp = (
        client_time.strip()
        if client_time and re.match(r"^([01]?\d|2[0-3]):[0-5]\d$", client_time.strip())
        else now.strftime("%H:%M")
    )
    if destination:
        path = safe_join(root, destination)
        if not path.is_file():
            raise FileNotFoundError(f"destination note not found: {destination}")
        rel = path.relative_to(root).as_posix()
    else:
        rel = ensure_daily_note(root, day)
        path = safe_join(root, rel)
    existing = path.read_text(encoding="utf-8")
    if existing and not existing.endswith("\n"):
        existing += "\n"
    appended = existing + f"\n- {stamp} — {entry_text}\n"
    # Bump ``updated`` so a concurrently open editor on another device is
    # told about the change instead of silently overwriting it (spec §5.6).
    path.write_text(
        _patch_updated(appended, now.isoformat(timespec="seconds")),
        encoding="utf-8",
    )
    return {"path": rel, "appended": entry_text}


# ---------------------------------------------------------------------------
# Related note discovery (spec §10 Phase 4)


def _link_summary(root: Path, resolved: str) -> dict:
    rel_path = f"{resolved}.md"
    target = root / rel_path
    if target.is_file():
        meta, body = parse_note(target.read_text(encoding="utf-8"))
        return {"path": rel_path, "title": note_title(rel_path, meta, body)}
    return {"path": rel_path, "title": Path(resolved).name}


def outgoing_links(root: Path, rel: str) -> list[dict]:
    """Resolved wikilink destinations of *rel*, in order, deduplicated."""
    path = safe_join(root, rel)
    if path.suffix.lower() != ".md" or not path.is_file():
        raise FileNotFoundError(f"note not found: {rel}")
    index = _build_index(root)
    source = _norm_target(rel)
    seen: set[str] = set()
    results: list[dict] = []
    for match in WIKILINK_RE.finditer(path.read_text(encoding="utf-8")):
        resolved = _resolve(root, match.group(1), index, source=source)
        if resolved is None or resolved == source or resolved in seen:
            continue
        seen.add(resolved)
        results.append(_link_summary(root, resolved))
    return results


def _link_map(root: Path) -> dict[str, set[str]]:
    """Source note path (no .md) → set of resolved wikilink targets."""
    index = _build_index(root)
    mapping: dict[str, set[str]] = {}
    for path, rel in _iter_markdown(root):
        source = _norm_target(rel)
        targets: set[str] = set()
        for match in WIKILINK_RE.finditer(path.read_text(encoding="utf-8")):
            resolved = _resolve(root, match.group(1), index, source=source)
            if resolved is not None and resolved != source:
                targets.add(resolved)
        mapping[source] = targets
    return mapping


def related_notes(root: Path, rel: str, limit: int = 10) -> list[dict]:
    """Notes that link to the same destinations as *rel* (co-references)."""
    mapping = _link_map(root)
    source = _norm_target(rel)
    targets = mapping.get(source, set())
    results: list[dict] = []
    for other, other_targets in mapping.items():
        if other == source:
            continue
        shared = targets & other_targets
        if shared:
            summary = _link_summary(root, other)
            summary["shared"] = len(shared)
            results.append(summary)
    results.sort(key=lambda item: (-item["shared"], item["path"]))
    return results[:limit]


# ---------------------------------------------------------------------------
# Link graph and AI link reading (spec §4.5 graph view, §6.4 research)


def graph(root: Path) -> dict:
    """Nodes and resolved-link edges for the graph view.

    Every note is a node (orphans included, as in Obsidian); every resolved
    wikilink between two *different* notes is an edge — deduplicated, no
    matter which heading or alias the link used. Self-links (including
    ``[[#Heading]]`` links to the note's own headings) are not edges;
    unresolved targets simply do not appear (broken-links reports those).
    """
    index = _build_index(root)
    nodes: list[dict] = []
    edges: list[dict] = []
    seen: set[tuple[str, str]] = set()
    for path, rel in _iter_markdown(root):
        source = _norm_target(rel)
        meta, body = parse_note(path.read_text(encoding="utf-8"))
        nodes.append(
            {
                "path": rel,
                "title": note_title(rel, meta, body),
                "type": str(meta.get("type") or default_type(rel)),
            }
        )
        for match in WIKILINK_RE.finditer(body):
            resolved = _resolve(root, match.group(1), index, source=source)
            if resolved is None or resolved == source:
                continue
            if (source, resolved) in seen:
                continue
            seen.add((source, resolved))
            edges.append({"source": rel, "target": f"{resolved}.md"})
    return {"nodes": nodes, "edges": edges}


def link_neighbours(root: Path, rel: str) -> list[str]:
    """Notes directly connected to *rel* by a resolved wikilink, either way.

    Research mode reads these (spec §6.4): the detailed linked notes an
    entity links to — and those linking back — become evidence even when
    their wording never matches the query. Sorted, so answers are stable.
    """
    path = safe_join(root, rel)
    if path.suffix.lower() != ".md" or not path.is_file():
        raise FileNotFoundError(f"note not found: {rel}")
    index = _build_index(root)
    source = _norm_target(rel)
    neighbours: set[str] = set()
    for match in WIKILINK_RE.finditer(path.read_text(encoding="utf-8")):
        resolved = _resolve(root, match.group(1), index, source=source)
        if resolved is not None and resolved != source:
            neighbours.add(f"{resolved}.md")
    for backlink in backlinks(root, rel):
        neighbours.add(backlink["path"])
    neighbours.discard(rel)
    return sorted(neighbours)


# ---------------------------------------------------------------------------
# Archive statistics (spec §10 Phase 4)


def _to_date(value: str) -> date | None:
    try:
        return date.fromisoformat(value)
    except ValueError:
        return None


def _current_streak(days: set[date], today: date) -> int:
    """Consecutive daily entries ending today (or yesterday, pre-entry)."""
    end = today if today in days else today - timedelta(days=1)
    streak = 0
    while end in days:
        streak += 1
        end -= timedelta(days=1)
    return streak


def _longest_streak(sorted_days: list[date]) -> int:
    best = current = 0
    previous: date | None = None
    for day in sorted_days:
        current = current + 1 if previous and (day - previous).days == 1 else 1
        best = max(best, current)
        previous = day
    return best


def stats(root: Path, today: date | None = None) -> dict:
    """Archive-wide statistics: totals, streaks, words, most-linked notes."""
    today = today or datetime.now().date()
    index = _build_index(root)
    by_type: dict[str, int] = {}
    daily_days: set[date] = set()
    words = 0
    link_counts: dict[str, int] = {}
    total = 0
    for path, rel in _iter_markdown(root):
        total += 1
        text = path.read_text(encoding="utf-8")
        meta, body = parse_note(text)
        note_type = str(meta.get("type") or default_type(rel))
        by_type[note_type] = by_type.get(note_type, 0) + 1
        if note_type == "daily":
            day = _to_date(str(meta.get("date", "")))
            if day:
                daily_days.add(day)
        words += len(body.split())
        for match in WIKILINK_RE.finditer(text):
            resolved = _resolve(root, match.group(1), index, source=_norm_target(rel))
            if resolved is not None:
                link_counts[resolved] = link_counts.get(resolved, 0) + 1

    sorted_days = sorted(daily_days)
    mentions = {
        f"{resolved}.md": count
        for resolved, count in link_counts.items()
        if (root / f"{resolved}.md").is_file()
    }
    top_linked = []
    for resolved, count in sorted(link_counts.items(), key=lambda kv: (-kv[1], kv[0]))[:10]:
        summary = _link_summary(root, resolved)
        summary["target"] = resolved
        summary["count"] = count
        top_linked.append(summary)
    return {
        "notes": total,
        "by_type": by_type,
        "daily_count": len(daily_days),
        "first_day": sorted_days[0].isoformat() if sorted_days else None,
        "last_day": sorted_days[-1].isoformat() if sorted_days else None,
        "current_streak": _current_streak(daily_days, today),
        "longest_streak": _longest_streak(sorted_days),
        "words": words,
        "top_linked": top_linked,
        "mentions": mentions,
    }


# ---------------------------------------------------------------------------
# Attachments (spec §4.1 folders, §5.3 insertion; photos expand in Phase 5)

_ATTACHMENT_KIND_FOLDERS = {"image": "Photos", "document": "Documents", "other": "Other"}
_DISALLOWED_ATTACHMENT_SUFFIXES = {".md", ".markdown"}


def _attachment_kind(suffix: str) -> str:
    mime, _ = mimetypes.guess_type(f"file{suffix}", strict=False)
    if mime and mime.startswith("image/"):
        return "image"
    if mime and (
        mime.startswith("text/")
        or mime == "application/pdf"
        or "word" in mime
        or "document" in mime
        or "sheet" in mime
        or "presentation" in mime
    ):
        return "document"
    return "other"


def save_attachment(
    root: Path, filename: str, data: bytes, today: date | None = None
) -> dict:
    """Store an uploaded binary under Attachments/<kind>/<year>/.

    Markdown is refused: it belongs in the archive as a note. The stored
    filename is sanitised; existing names get a numeric suffix.
    """
    if not data:
        raise ValueError("attachment is empty")
    suffix = Path(filename).suffix.lower()
    if suffix in _DISALLOWED_ATTACHMENT_SUFFIXES:
        raise ValueError("Markdown files are notes, not attachments")
    today = today or datetime.now().date()
    stem = re.sub(r"[^A-Za-z0-9._-]+", "-", Path(filename).stem).strip("-.")
    if not stem:
        stem = "attachment"
    kind = _attachment_kind(suffix)
    directory = root / "Attachments" / _ATTACHMENT_KIND_FOLDERS[kind] / str(today.year)
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / f"{stem}{suffix}"
    counter = 2
    while path.exists():
        path = directory / f"{stem}-{counter}{suffix}"
        counter += 1
    path.write_bytes(data)
    return {
        "path": path.relative_to(root).as_posix(),
        "kind": kind,
    }


def open_attachment(root: Path, rel: str) -> Path:
    """Resolve an attachment path; only Attachments/ is servable, and never .md."""
    path = safe_join(root, rel)
    attachments_root = (root / "Attachments").resolve()
    try:
        path.relative_to(attachments_root)
    except ValueError:
        raise ValueError(f"not an attachment: {rel}") from None
    if path.suffix.lower() in _DISALLOWED_ATTACHMENT_SUFFIXES:
        raise ValueError(f"not an attachment: {rel}")
    if not path.is_file():
        raise FileNotFoundError(f"attachment not found: {rel}")
    return path
