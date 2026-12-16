"""Retrieval evaluation harness for Phase 3 (spec §6.2–6.4, §10 Phase 3).

Measures any :class:`chronicle.retrieval.Retriever` against a golden
corpus of diary notes and graded relevance judgments, so search
refinements (and later the Phase 2 embedding models) are compared on
evidence rather than intuition.
"""
