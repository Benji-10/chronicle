"""Research mode tests (spec §6.4): counting, cancellation, citations."""
from __future__ import annotations

from datetime import date
from pathlib import Path


def _archive(tmp_path: Path) -> Path:
    notes = {
        # Ten recorded badminton sessions, two cancelled plans.
        "Daily/2026/01/2026-01-06.md": "# Tuesday, 6 January 2026\n\nBadminton with Arpit — won.\n",
        "Daily/2026/02/2026-02-24.md": "# Tuesday, 24 February 2026\n\nPlanned badminton with Arpit but he is ill — cancelled.\n",
        "Daily/2026/03/2026-03-14.md": "# Saturday, 14 March 2026\n\nbadminton with Arpit and Maya.\n",
        "Daily/2026/03/2026-03-28.md": "# Saturday, 28 March 2026\n\nWas going to play badminton. Never happened.\n",
        "Daily/2026/05/2026-05-05.md": "# Tuesday, 5 May 2026\n\nBadminton with Arpit. Best racket session, won 21–9.\n",
        # April notes that must NOT leak into "climbing in April" (date
        # phrases are filters, not search terms).
        "Daily/2026/04/2026-04-02.md": "# Thursday, 2 April 2026\n\nClimbing with Quynn.\n",
        "Daily/2026/04/2026-04-18.md": "# Saturday, 18 April 2026\n\nMuseum with Maya, then ramen.\n",
        "People/Arpit.md": "# Arpit\n\nBadminton partner and old flatmate.\n",
        "People/Quynn.md": "# Quynn\n\nClimbing partner.\n",
        "Activities/badminton.md": "# Badminton\n\nWeekly badminton, usually Tuesdays with Arpit.\n",
    }
    for rel, body in notes.items():
        path = tmp_path / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body, encoding="utf-8")
    return tmp_path


TODAY = date(2026, 12, 16)


def test_aggregate_counts_recorded_and_excludes_cancelled(tmp_path: Path):
    from chronicle import research

    result = research.research(
        _archive(tmp_path),
        "How many times did I play badminton this year?",
        today=TODAY,
    )
    assert result["mode"] == "aggregate"
    # 3 recorded daily sessions; the two cancelled plans are evidence but
    # never counted as sessions (spec §6.4).
    assert result["counted"] == 3
    assert result["cancelledCount"] == 2
    assert "3 recorded entries" in result["summary"]
    cancelled = [entry for entry in result["entries"] if entry["cancelled"]]
    assert {entry["day"] for entry in cancelled} == {"2026-02-24", "2026-03-28"}


def test_summary_never_claims_a_real_world_count(tmp_path: Path):
    from chronicle import research

    result = research.research(
        _archive(tmp_path), "How many times did I play badminton?", today=TODAY
    )
    assert "recorded" in result["summary"]
    assert result["mayBeIncomplete"] is True
    assert result["disclaimer"]


def test_when_last_answers_with_most_recent_date(tmp_path: Path):
    from chronicle import research

    result = research.research(
        _archive(tmp_path), "When did I last see Arpit?", today=TODAY
    )
    assert result["mode"] == "when-last"
    assert "2026-05-05" in result["summary"]
    recorded = [e for e in result["entries"] if not e["cancelled"]]
    assert recorded[0]["day"] == "2026-05-05"


def test_date_phrase_is_a_filter_not_a_search_term(tmp_path: Path):
    from chronicle import research

    result = research.research(
        _archive(tmp_path), "climbing with Quynn in April", today=TODAY
    )
    paths = {entry["path"] for entry in result["entries"]}
    assert paths == {"Daily/2026/04/2026-04-02.md"}
    assert result["dateFilter"] == {
        "from": "2026-04-01",
        "to": "2026-04-30",
        "label": "April 2026",
    }


def test_pure_date_question_browses_the_range(tmp_path: Path):
    from chronicle import research

    result = research.research(
        _archive(tmp_path), "What did I do this year?", today=TODAY
    )
    assert result["counted"] == 7  # every daily note in range, newest first
    days = [entry["day"] for entry in result["entries"]]
    assert days == sorted(days, reverse=True)


def test_entity_expansion_finds_notes_that_only_mention_the_person(tmp_path: Path):
    from chronicle import research

    result = research.research(
        _archive(tmp_path), "What have I done with Quynn?", today=TODAY
    )
    assert "Quynn" in result["entities"]
    assert "Daily/2026/04/2026-04-02.md" in {
        entry["path"] for entry in result["entries"]
    }


def test_entries_carry_citation_fields(tmp_path: Path):
    from chronicle import research

    result = research.research(_archive(tmp_path), "badminton", today=TODAY)
    entry = result["entries"][0]
    assert set(entry) >= {"path", "title", "day", "excerpt", "score", "cancelled"}


def test_empty_query_is_rejected(tmp_path: Path):
    import pytest
    from chronicle import research

    with pytest.raises(ValueError):
        research.research(_archive(tmp_path), "   ")


def test_linked_notes_are_read_and_incorporated(tmp_path: Path):
    from chronicle import research

    root = _archive(tmp_path)
    # A detailed linked note: its wording never matches the query, so only
    # the link graph can bring it in as evidence (spec §6.4).
    (root / "Places").mkdir(parents=True, exist_ok=True)
    (root / "Places" / "Old Harbour.md").write_text(
        "# Old Harbour\n\nThe market by the docks.\n", encoding="utf-8"
    )
    (root / "People" / "Quynn.md").write_text(
        "# Quynn\n\nClimbing partner. Favourite spot: [[Places/Old Harbour]].\n",
        encoding="utf-8",
    )
    result = research.research(root, "What have I done with Quynn?", today=TODAY)
    assert "Quynn" in result["entities"]
    assert "Places/Old Harbour.md" in {entry["path"] for entry in result["entries"]}
