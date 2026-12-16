"""Standard ranking metrics over graded relevance judgments.

Judgments are per note: 3 directly answers, 2 relevant supporting
evidence, 1 background. Recall/precision treat grade >= 2 as relevant;
nDCG uses the full grading with gains ``2**grade - 1`` (0, 1, 3, 7).
"""
from __future__ import annotations

import math
from typing import Sequence


def _relevant_set(grades: dict[str, int], threshold: int = 2) -> set[str]:
    return {path for path, grade in grades.items() if grade >= threshold}


def recall_at_k(
    ranked: Sequence[str], grades: dict[str, int], k: int, threshold: int = 2
) -> float:
    relevant = _relevant_set(grades, threshold)
    if not relevant:
        return 0.0
    found = set(ranked[:k]) & relevant
    return len(found) / len(relevant)


def precision_at_k(
    ranked: Sequence[str], grades: dict[str, int], k: int, threshold: int = 2
) -> float:
    if not ranked[:k]:
        return 0.0
    relevant = _relevant_set(grades, threshold)
    found = set(ranked[:k]) & relevant
    return len(found) / len(ranked[:k])


def reciprocal_rank(
    ranked: Sequence[str], grades: dict[str, int], k: int, threshold: int = 2
) -> float:
    relevant = _relevant_set(grades, threshold)
    for position, path in enumerate(ranked[:k], start=1):
        if path in relevant:
            return 1.0 / position
    return 0.0


def ndcg_at_k(
    ranked: Sequence[str], grades: dict[str, int], k: int
) -> float:
    """Normalised discounted cumulative gain with graded gains.

    DCG  = sum((2**grade - 1) / log2(rank + 1)) for the top k.
    IDCG = DCG of the ideal ordering (all judged notes, best first).
    """
    dcg = 0.0
    for position, path in enumerate(ranked[:k], start=1):
        dcg += (2 ** grades.get(path, 0) - 1) / math.log2(position + 1)
    ideal = sorted(grades.values(), reverse=True)[:k]
    idcg = sum(
        (2 ** grade - 1) / math.log2(position + 1)
        for position, grade in enumerate(ideal, start=1)
    )
    return dcg / idcg if idcg > 0 else 0.0


def evaluate(
    ranked: Sequence[str], grades: dict[str, int], k: int
) -> dict[str, float]:
    """All metrics for one query, at one cutoff."""
    return {
        "recall": recall_at_k(ranked, grades, k),
        "precision": precision_at_k(ranked, grades, k),
        "mrr": reciprocal_rank(ranked, grades, k),
        "ndcg": ndcg_at_k(ranked, grades, k),
    }


def mean(values: Sequence[float]) -> float:
    return sum(values) / len(values) if values else 0.0
