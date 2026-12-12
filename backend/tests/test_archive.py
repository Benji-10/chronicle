"""Unit tests for the Markdown archive layer."""
from __future__ import annotations

from datetime import date
from pathlib import Path

import pytest

from chronicle import archive


@pytest.fixture()
def root(tmp_path: Path) -> Path:
    archive.init_archive(tmp_path)
    return tmp_path


def test_init_creates_structure(root: Path):
    assert (root / "Daily").is_dir()
    assert (root / "Ideas" / "Active").is_dir()
    assert (root / "Attachments" / "Photos").is_dir()
    assert (root / "System" / "Settings").is_dir()
    assert (root / "Inbox" / "Retrospective Memories.md").is_file()


def test_daily_note_template(root: Path):
    rel = archive.ensure_daily_note(root, date(2026, 12, 12))
    assert rel == "Daily/2026/12/2026-12-12.md"
    text = (root / rel).read_text(encoding="utf-8")
    assert "id: 20261212" in text
    assert "type: daily" in text
    assert "date: 2026-12-12" in text
    assert "# Saturday, 12 December 2026" in text


def test_daily_note_is_idempotent(root: Path):
    archive.ensure_daily_note(root, date(2026, 12, 12))
    rel = archive.ensure_daily_note(root, date(2026, 12, 12))
    text = (root / rel).read_text(encoding="utf-8")
    assert text.count("# Saturday, 12 December 2026") == 1


def test_backlinks_resolve_paths_bare_names_and_aliases(root: Path):
    archive.create_note(root, "People/Quynn.md", "# Quynn\n")
    rel = archive.ensure_daily_note(root, date(2026, 12, 12))
    daily = root / rel
    daily.write_text(
        daily.read_text(encoding="utf-8")
        + "Played badminton with [[People/Quynn]] and [[Quynn]] again.\n",
        encoding="utf-8",
    )
    links = archive.backlinks(root, "People/Quynn.md")
    assert len(links) == 1
    assert links[0]["path"] == rel
    assert links[0]["contexts"]


def test_alias_resolution(root: Path):
    archive.create_note(
        root, "People/Alexandra.md", "# Alexandra\n", meta={"aliases": ["Alex"]}
    )
    rel = archive.ensure_daily_note(root, date(2026, 12, 12))
    daily = root / rel
    daily.write_text(
        daily.read_text(encoding="utf-8") + "Coffee with [[Alex]].\n",
        encoding="utf-8",
    )
    links = archive.backlinks(root, "People/Alexandra.md")
    assert len(links) == 1


def test_broken_links_are_reported(root: Path):
    rel = archive.ensure_daily_note(root, date(2026, 12, 12))
    daily = root / rel
    daily.write_text(
        daily.read_text(encoding="utf-8") + "Thinking about [[Ideas/Hybrid smartwatch]].\n",
        encoding="utf-8",
    )
    broken = archive.broken_links(root)
    assert {"source": rel, "target": "Ideas/Hybrid smartwatch"} in broken


def test_rename_updates_wikilinks(root: Path):
    archive.create_note(root, "People/Quynn.md", "# Quynn\n")
    rel = archive.ensure_daily_note(root, date(2026, 12, 12))
    daily = root / rel
    daily.write_text(
        daily.read_text(encoding="utf-8") + "Met [[People/Quynn]] and later [[Quynn]].\n",
        encoding="utf-8",
    )
    result = archive.rename_note(root, "People/Quynn.md", "People/Quynn-S.md")
    assert result["notes_with_updated_links"] == 1
    text = (root / rel).read_text(encoding="utf-8")
    assert "[[People/Quynn-S]]" in text
    assert "[[Quynn-S]]" in text
    assert "[[People/Quynn]]" not in text
    links = archive.backlinks(root, "People/Quynn-S.md")
    assert len(links) == 1


def test_quick_capture_appends_timestamped_entry(root: Path):
    result = archive.quick_capture(root, "Saw a fox in the garden")
    assert result["path"] == archive.daily_note_relpath(date.today())
    text = (root / result["path"]).read_text(encoding="utf-8")
    assert "— Saw a fox in the garden" in text


def test_quick_capture_to_destination(root: Path):
    result = archive.quick_capture(
        root, "Idea about smartwatch", destination="Inbox/Quick Entries.md"
    )
    assert result["path"] == "Inbox/Quick Entries.md"
    text = (root / result["path"]).read_text(encoding="utf-8")
    assert "— Idea about smartwatch" in text


def test_search_returns_snippet(root: Path):
    rel = archive.ensure_daily_note(root, date(2026, 11, 15))
    daily = root / rel
    daily.write_text(
        daily.read_text(encoding="utf-8")
        + "Ate ramen at a small place near the station.\n",
        encoding="utf-8",
    )
    hits = archive.search_notes(root, "ramen")
    assert len(hits) == 1
    assert hits[0]["path"] == rel
    assert "ramen" in hits[0]["snippet"].lower()


def test_safe_join_rejects_escapes(root: Path):
    with pytest.raises(ValueError):
        archive.safe_join(root, "../outside.md")
    with pytest.raises(ValueError):
        archive.safe_join(root, "Daily/../../escape.md")


def test_write_note_preserves_frontmatter_except_updated(root: Path):
    rel = archive.ensure_daily_note(root, date(2026, 12, 12))
    before = (root / rel).read_text(encoding="utf-8")
    archive.write_note(root, rel, before + "\nWrote a bit more.\n")
    after = (root / rel).read_text(encoding="utf-8")
    assert "id: 20261212" in after
    assert "created:" in after
    assert "updated:" in after
    assert "Wrote a bit more." in after


def test_list_notes_excludes_system(root: Path):
    notes = archive.list_notes(root)
    paths = [n["path"] for n in notes]
    assert "Inbox/Quick Entries.md" in paths
    assert all(not p.startswith("System/") for p in paths)
