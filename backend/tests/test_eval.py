"""Evaluation harness tests: metrics, judgments consistency, baseline guard."""
from __future__ import annotations

import json
from pathlib import Path

from chronicle import retrieval

from eval import metrics, run

CORPUS = run.CORPUS
QUERIES = run.load_queries()


# --- metrics (hand-computed) -------------------------------------------------


def test_recall_and_precision_at_k():
    ranked = ["a", "b", "c", "d"]
    grades = {"a": 3, "c": 2, "z": 2}  # relevant: a, c, z
    assert metrics.recall_at_k(ranked, grades, 2) == 1 / 3  # a found of 3
    assert metrics.precision_at_k(ranked, grades, 2) == 1 / 2
    assert metrics.recall_at_k(ranked, grades, 10) == 2 / 3  # a and c


def test_reciprocal_rank():
    ranked = ["x", "y", "a"]
    grades = {"a": 3}
    assert metrics.reciprocal_rank(ranked, grades, 10) == 1 / 3
    assert metrics.reciprocal_rank(ranked, grades, 2) == 0.0


def test_ndcg_perfect_ranking_scores_one():
    grades = {"a": 3, "b": 2, "c": 1}
    assert metrics.ndcg_at_k(["a", "b", "c"], grades, 3) == 1.0
    assert metrics.ndcg_at_k(["c", "b", "a"], grades, 3) < 0.75


# --- judgment set consistency ------------------------------------------------


def test_every_judged_path_exists_in_the_corpus():
    for query in QUERIES:
        for path in query["relevant"]:
            assert (CORPUS / path).is_file(), f"{query['id']}: {path}"


def test_grades_and_categories_are_valid():
    categories = {
        "simple", "semantic", "entity", "aggregate",
        "multi-entity", "short", "multilingual", "cancelled",
    }
    assert len(QUERIES) >= 20
    for query in QUERIES:
        assert query["category"] in categories
        assert query["relevant"]
        assert all(0 <= grade <= 3 for grade in query["relevant"].values())
        assert any(grade >= 2 for grade in query["relevant"].values())


def test_corpus_covers_the_evaluation_criteria():
    # Spec §6.2: multilingual entries, short entries, differently worded
    # descriptions of the same activity, cancelled plans.
    text = "\n".join(
        path.read_text(encoding="utf-8")
        for path in CORPUS.rglob("*.md")
    )
    assert "Séance de badminton" in text  # multilingual, accented
    assert "Escalade en salle" in text
    assert "Badminton mit Arpit gespielt" in text
    assert "Racket session" in text  # differently worded activity
    assert "cancelled" in text  # cancelled plans
    assert "Chess with Quynn.\n" in text  # short entry


# --- the runner and the refinement guard --------------------------------------


def test_run_compares_both_retrievers():
    report = run.run(10)
    assert set(report["retrievers"]) == {"substring", "bm25"}
    for name, data in report["retrievers"].items():
        for metric in ("recall", "precision", "mrr", "ndcg"):
            assert 0.0 <= data["overall"][metric] <= 1.0
        assert data["queries"], f"{name} produced no per-query results"


def test_bm25_refinement_beats_the_substring_baseline():
    """The search-refinement claim, continuously verified (spec §10 Phase 3)."""
    report = run.run(10)
    baseline = report["retrievers"]["substring"]["overall"]
    refined = report["retrievers"]["bm25"]["overall"]
    assert refined["recall"] > baseline["recall"]
    assert refined["ndcg"] > baseline["ndcg"]


def test_reports_are_written(tmp_path: Path, monkeypatch):
    import pytest

    monkeypatch.chdir(Path(__file__).resolve().parents[1])
    exit_code = run.main(["--out", str(tmp_path), "--check"])
    assert exit_code == 0
    payload = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    assert payload["corpus"]["notes"] >= 38
    assert (tmp_path / "report.md").read_text(encoding="utf-8").startswith(
        "# Phase 3 retrieval evaluation report"
    )


def test_known_lexical_limitations_are_stable():
    """The documented weaknesses must stay measurable, not silently shift."""
    report = run.run(10)
    queries = report["retrievers"]["bm25"]["queries"]
    # Cross-language: the French climbing note cannot be found from English.
    assert queries["climbing-cross-lingual"]["recall"] < 1.0
    # Vocabulary mismatch: "matches" never appears in the diary wording.
    assert queries["matches-win-loss"]["recall"] == 0.0
