"""Retrieval layer tests: tokenisation, passages, BM25, cache, config."""
from __future__ import annotations

from pathlib import Path

import pytest

from chronicle import retrieval


def _note(root: Path, rel: str, text: str) -> Path:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def _archive(tmp_path: Path) -> Path:
    _note(
        tmp_path,
        "Daily/2026/03/2026-03-14.md",
        "# Saturday, 14 March 2026\n\nbadminton with Arpit — won 21–15.\n",
    )
    _note(
        tmp_path,
        "Daily/2026/03/2026-03-21.md",
        "# Saturday, 21 March 2026\n\nLong chess game at the café.\n",
    )
    _note(
        tmp_path,
        "Daily/2026/03/2026-03-28.md",
        "# Saturday, 28 March 2026\n\nWas going to play badminton. Never happened.\n",
    )
    _note(tmp_path, "People/Arpit.md", "# Arpit\n\nBadminton partner.\n")
    return tmp_path


# --- tokenisation -----------------------------------------------------------


def test_tokenize_folds_accents_and_stems_plurals():
    assert retrieval.tokenize("Séances") == ["seance"]
    assert retrieval.tokenize("racket sessions") == ["racket", "session"]


def test_tokenize_drops_stopwords():
    assert "the" not in retrieval.tokenize("The badminton match was great")
    assert "did" not in retrieval.tokenize("When did I last see Arpit?")


# --- passages ---------------------------------------------------------------


def test_passages_split_quick_captures_and_keep_heading_context():
    text = (
        "# Saturday, 14 March 2026\n\n"
        "Badminton with Arpit.\n\n"
        "- 22:05 — booked next week's court\n"
    )
    passages = retrieval.note_passages("Daily/2026/03/2026-03-14.md", text)
    # The heading is its own passage (titles are searchable), the paragraph
    # and the quick capture are separate, each carrying heading context.
    assert len(passages) == 3
    quick = [p for p in passages if "22:05" in p.text][0]
    assert quick.text.startswith("#")  # heading context survives
    assert len([p for p in passages if "Badminton with Arpit" in p.text]) == 1
    assert all(p.day is not None for p in passages)


def test_passage_day_none_for_non_daily_notes():
    passages = retrieval.note_passages("People/Arpit.md", "# Arpit\n\nPartner.\n")
    assert passages[0].day is None


# --- BM25 -------------------------------------------------------------------


def test_bm25_ranks_note_matching_more_terms_first(tmp_path: Path):
    root = _archive(tmp_path)
    _note(
        root,
        "Daily/2026/04/2026-04-02.md",
        "# Thursday, 2 April 2026\n\n"
        "Badminton, then chess at the café with Arpit.\n",
    )
    retriever = retrieval.build_retriever(root, "bm25")
    hits = retriever.search("badminton café", limit=10)
    # The note containing both query terms outranks the single-term notes,
    # despite being longer.
    assert hits[0].note_path == "Daily/2026/04/2026-04-02.md"
    assert hits[0].score > 0.0


def test_bm25_collapses_to_note_level(tmp_path: Path):
    root = _archive(tmp_path)
    retriever = retrieval.build_retriever(root, "bm25")
    hits = retriever.search("badminton", limit=10)
    paths = [hit.note_path for hit in hits]
    assert len(paths) == len(set(paths))


def test_substring_retriever_matches_whole_string_only(tmp_path: Path):
    root = _archive(tmp_path)
    retriever = retrieval.build_retriever(root, "substring")
    hits = retriever.search("badminton with arpit", limit=10)
    assert [hit.note_path for hit in hits] == ["Daily/2026/03/2026-03-14.md"]
    assert all(hit.score == 0.0 for hit in hits)


# --- serving cache and configuration -----------------------------------------


def test_get_retriever_rebuilds_when_archive_changes(tmp_path: Path):
    root = _archive(tmp_path)
    first = retrieval.get_retriever(root)
    assert isinstance(first, retrieval.BM25Retriever)
    # Same state -> same instance.
    assert retrieval.get_retriever(root) is first
    # A new note must be reflected without restart (re-index trigger).
    _note(root, "Daily/2026/04/2026-04-07.md",
          "# Tuesday, 7 April 2026\n\nramen dinner with Maya.\n")
    hits = retrieval.get_retriever(root).search("ramen", limit=5)
    assert [hit.note_path for hit in hits] == ["Daily/2026/04/2026-04-07.md"]


def test_embedding_model_change_invalidates_index(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    root = _archive(tmp_path)
    first = retrieval.get_retriever(root)
    monkeypatch.setenv("CHRONICLE_EMBEDDING_MODEL", "qwen3-embedding-0.6b")
    second = retrieval.get_retriever(root)
    assert second is not first, "model change must trigger re-indexing (spec §6.2)"


def test_retriever_selection_from_environment(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    root = _archive(tmp_path)
    monkeypatch.setenv("CHRONICLE_RETRIEVER", "substring")
    assert isinstance(retrieval.get_retriever(root), retrieval.SubstringRetriever)
    monkeypatch.setenv("CHRONICLE_RETRIEVER", "nonsense")
    assert isinstance(retrieval.get_retriever(root), retrieval.BM25Retriever)


def test_status_reports_configuration(tmp_path: Path):
    root = _archive(tmp_path)
    status = retrieval.status(root)
    assert status["retriever"] == "bm25"
    assert status["embeddingModel"] is None
    assert status["notes"] == 4
    assert status["passages"] >= 4


def test_search_dicts_carry_score(tmp_path: Path):
    root = _archive(tmp_path)
    results = retrieval.search(root, "badminton")
    assert results, "expected hits"
    assert "badminton" in results[0]["snippet"].lower()
    assert set(results[0]) == {"path", "title", "snippet", "score"}
