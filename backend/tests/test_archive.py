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


def test_quick_capture_uses_client_device_date_and_time(root: Path):
    # Offline captures carry the client's local date/time (spec §5.6).
    result = archive.quick_capture(
        root, "Evening walk", client_date="2026-05-05", client_time="21:30"
    )
    assert result["path"] == "Daily/2026/05/2026-05-05.md"
    text = (root / result["path"]).read_text(encoding="utf-8")
    assert "21:30 — Evening walk" in text


def test_quick_capture_falls_back_on_bad_client_values(root: Path):
    result = archive.quick_capture(
        root, "Fallback", client_date="not-a-date", client_time="99:99"
    )
    assert result["path"] == archive.daily_note_relpath(date.today())


def test_quick_capture_bumps_updated_for_conflict_detection(root: Path):
    # A capture made on another device must be visible to a concurrently
    # open editor via the updated timestamp (spec §5.6).
    rel = archive.quick_capture(root, "from the phone")["path"]
    assert "updated:" in (root / rel).read_text(encoding="utf-8")


def test_write_note_conflict_detection(root: Path):
    rel = archive.ensure_daily_note(root, date(2026, 12, 12))
    content = (root / rel).read_text(encoding="utf-8")
    first = archive.write_note(root, rel, content + "\nDevice A writes.\n")
    # Device B still holds the original (no updated) expectation.
    with pytest.raises(archive.NoteConflict):
        archive.write_note(root, rel, content + "\nDevice B writes.\n", expected_updated="")
    # B reloads (picking up A's line) and retries with the current value.
    reloaded = (root / rel).read_text(encoding="utf-8")
    archive.write_note(
        root, rel, reloaded + "\nDevice B writes too.\n", expected_updated=first["updated"]
    )
    text = (root / rel).read_text(encoding="utf-8")
    assert "Device A writes." in text
    assert "Device B writes too." in text


def test_outgoing_links_resolved_deduplicated(root: Path):
    archive.create_note(root, "People/Quynn.md", "# Quynn\n")
    archive.create_note(root, "Ideas/Hybrid smartwatch.md", "# Hybrid smartwatch\n")
    rel = archive.ensure_daily_note(root, date(2026, 12, 12))
    daily = root / rel
    daily.write_text(
        daily.read_text(encoding="utf-8")
        + "Walked with [[People/Quynn]] about [[Ideas/Hybrid smartwatch]]"
        " and [[Quynn]] again.\n",
        encoding="utf-8",
    )
    links = archive.outgoing_links(root, rel)
    assert [link["path"] for link in links] == [
        "People/Quynn.md",
        "Ideas/Hybrid smartwatch.md",
    ]


def test_related_notes_share_destinations(root: Path):
    archive.create_note(root, "People/Quynn.md", "# Quynn\n")
    first = archive.ensure_daily_note(root, date(2026, 12, 12))
    second = archive.ensure_daily_note(root, date(2026, 12, 13))
    (root / second).write_text(
        (root / second).read_text(encoding="utf-8") + "Coffee with [[People/Quynn]].\n",
        encoding="utf-8",
    )
    related = archive.related_notes(root, first)
    # The second day links to Quynn, the first day links to nothing → not related.
    assert related == []
    (root / first).write_text(
        (root / first).read_text(encoding="utf-8") + "Badminton with [[People/Quynn]].\n",
        encoding="utf-8",
    )
    related = archive.related_notes(root, first)
    assert [item["path"] for item in related] == [second]
    assert related[0]["shared"] == 1


def test_stats_counts_streaks_and_mentions(root: Path):
    archive.create_note(root, "People/Quynn.md", "# Quynn\n")
    for day in (date(2026, 3, 1), date(2026, 3, 2), date(2026, 3, 3)):
        rel = archive.ensure_daily_note(root, day)
    (root / "Daily/2026/03/2026-03-03.md").write_text(
        (root / "Daily/2026/03/2026-03-03.md").read_text(encoding="utf-8")
        + "Lunch with [[People/Quynn]].\n",
        encoding="utf-8",
    )
    result = archive.stats(root, today=date(2026, 3, 3))
    assert result["notes"] >= 4  # three dailies + Quynn (+ inbox seeds)
    assert result["daily_count"] == 3
    assert result["first_day"] == "2026-03-01"
    assert result["last_day"] == "2026-03-03"
    assert result["current_streak"] == 3
    assert result["longest_streak"] == 3
    assert result["words"] > 0
    assert result["mentions"]["People/Quynn.md"] == 1
    assert result["top_linked"][0]["target"] == "People/Quynn"


def test_stats_streak_allows_gap_today(root: Path):
    for day in (date(2026, 3, 1), date(2026, 3, 2)):
        archive.ensure_daily_note(root, day)
    result = archive.stats(root, today=date(2026, 3, 3))
    # No entry today yet: the streak counts up to yesterday.
    assert result["current_streak"] == 2


def test_save_and_open_attachment_roundtrip(root: Path):
    result = archive.save_attachment(
        root, "holiday photo !!.jpeg", b"jpeg-bytes", today=date(2026, 6, 1)
    )
    assert result["kind"] == "image"
    assert result["path"] == "Attachments/Photos/2026/holiday-photo.jpeg"
    path = archive.open_attachment(root, result["path"])
    assert path.read_bytes() == b"jpeg-bytes"
    # Name collisions get a numeric suffix, never an overwrite.
    second = archive.save_attachment(
        root, "holiday photo !!.jpeg", b"other", today=date(2026, 6, 1)
    )
    assert second["path"] != result["path"]


def test_attachment_kind_routing(root: Path):
    kinds = {
        "scan.pdf": "document",
        "notes.txt": "document",
        "tune.mp3": "other",
        "snap.png": "image",
    }
    for name, kind in kinds.items():
        result = archive.save_attachment(root, name, b"data", today=date(2026, 6, 1))
        assert result["kind"] == kind


def test_attachments_refuse_markdown_and_escapes(root: Path):
    with pytest.raises(ValueError):
        archive.save_attachment(root, "plan.md", b"not an attachment")
    with pytest.raises(ValueError):
        archive.open_attachment(root, "Daily/2026/12/2026-12-12.md")
    with pytest.raises(ValueError):
        archive.open_attachment(root, "../../etc/passwd")
    with pytest.raises(FileNotFoundError):
        archive.open_attachment(root, "Attachments/Photos/2026/missing.png")


def test_quick_capture_to_destination(root: Path):
    result = archive.quick_capture(
        root, "Idea about smartwatch", destination="Inbox/Quick Entries.md"
    )
    assert result["path"] == "Inbox/Quick Entries.md"
    text = (root / result["path"]).read_text(encoding="utf-8")
    assert "— Idea about smartwatch" in text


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


# --- Obsidian-style heading links, headings and the graph (spec §4.5) ----


def test_note_headings_skip_code_fences(root: Path):
    body = (
        "# Title\n\nIntro.\n\n## Section A\n\n"
        "```yaml\n# not a heading\n```\n\n"
        "### Deep ###\n\n~~~\n# also not\n~~~\n"
    )
    assert archive.note_headings(body) == ["Title", "Section A", "Deep"]


def test_list_notes_carries_headings(root: Path):
    archive.create_note(root, "Ideas/Active/my note.md", "# Title\n\n## Section\n")
    info = next(
        note
        for note in archive.list_notes(root)
        if note["path"] == "Ideas/Active/my note.md"
    )
    assert info["headings"] == ["Title", "Section"]


def test_heading_links_resolve_and_same_note_links_never_break(root: Path):
    archive.create_note(root, "Places/Paris.md", "# Paris\n\n## Riverbanks\n\nThe Seine.\n")
    rel = archive.ensure_daily_note(root, date(2026, 12, 12))
    daily = root / rel
    daily.write_text(
        daily.read_text(encoding="utf-8")
        + "Walked the [[Places/Paris#Riverbanks|banks]], then a [[#Journal]] section.\n",
        encoding="utf-8",
    )
    # The anchored link resolves like a plain link; the same-note link is fine.
    assert archive.broken_links(root) == []
    links = archive.backlinks(root, "Places/Paris.md")
    assert len(links) == 1
    assert links[0]["path"] == rel
    assert any("#Riverbanks" in context for context in links[0]["contexts"])
    # An unresolved NOTE still reports, anchor and all.
    daily.write_text(
        daily.read_text(encoding="utf-8") + "Also [[Nowhere#Somewhere]].\n",
        encoding="utf-8",
    )
    assert {"source": rel, "target": "Nowhere#Somewhere"} in archive.broken_links(root)


def test_rename_keeps_heading_anchors_and_aliases(root: Path):
    archive.create_note(root, "Places/Paris.md", "# Paris\n\n## Riverbanks\n")
    rel = archive.ensure_daily_note(root, date(2026, 12, 12))
    daily = root / rel
    daily.write_text(
        daily.read_text(encoding="utf-8")
        + "See [[Paris#Riverbanks]] and [[Places/Paris.md#Riverbanks|banks]].\n",
        encoding="utf-8",
    )
    archive.rename_note(root, "Places/Paris.md", "Places/France/Paris.md")
    text = (root / rel).read_text(encoding="utf-8")
    assert "[[Paris#Riverbanks]]" in text
    assert "[[Places/France/Paris#Riverbanks|banks]]" in text
    assert archive.broken_links(root) == []


def test_graph_nodes_and_edges(root: Path):
    archive.create_note(root, "Places/Paris.md", "---\ntype: place\n---\n\n# Paris\n\nThe city.\n")
    archive.create_note(root, "People/Jane.md", "---\ntype: person\n---\n\n# Jane\n\nLikes [[Paris]] and [[Places/Paris.md|Paris]].\n")
    rel = archive.ensure_daily_note(root, date(2026, 12, 12))
    daily = root / rel
    daily.write_text(
        daily.read_text(encoding="utf-8")
        + "A [[Nowhere]] link, and a [[#Heading]] own-heading link.\n",
        encoding="utf-8",
    )
    data = archive.graph(root)
    paths = {node["path"] for node in data["nodes"]}
    # Every note is a node, orphans included; Jane's two Paris links are one
    # deduplicated edge; broken and same-note links are no edges at all.
    assert {"People/Jane.md", "Places/Paris.md", rel} <= paths
    assert {"source": "People/Jane.md", "target": "Places/Paris.md"} in [
        {"source": edge["source"], "target": edge["target"]}
        for edge in data["edges"]
    ]
    assert data["edges"] == [
        {"source": "People/Jane.md", "target": "Places/Paris.md"},
    ]
    paris = next(
        node for node in data["nodes"] if node["path"] == "Places/Paris.md"
    )
    assert paris["title"] == "Paris"
    # Same type rule as NoteInfo: frontmatter type, else the top folder.
    assert paris["type"] == "places"


def test_link_neighbours_go_both_directions(root: Path):
    archive.create_note(root, "Places/Paris.md", "# Paris\n")
    archive.create_note(root, "People/Jane.md", "# Jane\n\nLoves [[Paris]].\n")
    archive.create_note(root, "Places/Lyon.md", "# Lyon\n\nSee [[Places/Paris]] too.\n")
    rel = archive.ensure_daily_note(root, date(2026, 12, 12))
    daily = root / rel
    daily.write_text(
        daily.read_text(encoding="utf-8") + "Trip to [[Paris]].\n", encoding="utf-8"
    )
    # Outgoing (Lyon), incoming (Jane, the daily note), sorted and deduplicated.
    assert archive.link_neighbours(root, "Places/Paris.md") == [
        "Daily/2026/12/2026-12-12.md",
        "People/Jane.md",
        "Places/Lyon.md",
    ]
