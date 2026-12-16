"""Retrieval layer (spec §6.1, §3.2): passage chunking and retrievers.

The Markdown archive remains the source of truth; retrieval works on
*passages* (meaningful chunks of a note) so answers can cite the exact
section, not just the file.

Two retrievers ship today, both dependency-free and entirely local:

``substring``
    The Phase 1 behaviour kept as an evaluation baseline: a case-insensitive
    whole-string match per note, in file-walk order.

``bm25``
    Ranked lexical retrieval over note passages (Okapi BM25, k1=1.5,
    b=0.75) with accent folding and light plural stemming. This is the
    default and backs ``/api/search``.

Both implement the same :class:`Retriever` interface, so a Khoj-backed
semantic retriever (Phase 2, spec §3.2 architectural independence) can be
added without changing any caller. The configured embedding model
(``CHRONICLE_EMBEDDING_MODEL``) is part of the index cache key on purpose:
changing embedding models must trigger re-indexing (spec §6.2).
"""
from __future__ import annotations

import math
import re
import unicodedata
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path
from typing import Iterable, Optional, Protocol

from . import archive
from .config import embedding_model, retriever_name

# --- Tokenisation -----------------------------------------------------------

# Unicode word characters except underscore: keeps letters of any script,
# digits and apostrophes are dropped. Accents are folded first so "Séance"
# and "seance" match (spec §6.2 multilingual retrieval).
_TOKEN_RE = re.compile(r"[^\W_]+", re.UNICODE)

# A deliberately small stopword list: BM25's IDF mostly handles frequent
# terms, and diary prose is short — dropping too much hurts recall.
_STOPWORDS = {
    "a", "an", "and", "are", "as", "at", "be", "been", "being", "but", "by",
    "did", "do", "does", "for", "had", "has", "have", "i", "in", "is", "it",
    "its", "me", "my", "of", "on", "or", "so", "that", "the", "their",
    "them", "they", "this", "to", "was", "we", "were", "what", "when",
    "which", "who", "with", "you", "your",
}

_QUICK_CAPTURE_RE = re.compile(r"^- (\d{1,2}:\d{2}) — ", re.MULTILINE)


def fold_accents(text: str) -> str:
    """NFKD-fold text so diacritics never split a match."""
    decomposed = unicodedata.normalize("NFKD", text)
    return "".join(ch for ch in decomposed if not unicodedata.combining(ch))


def _stem(token: str) -> str:
    """Light, conservative plural stemming (corpus and query, symmetric).

    Only unambiguous English plural forms are touched — the goal is for
    "sessions" to match "session", not real morphology.
    """
    if len(token) > 4 and token.endswith("ies"):
        return token[:-3] + "y"
    if len(token) > 4 and token.endswith("sses"):
        return token[:-2]
    if (
        len(token) > 3
        and token.endswith("s")
        and not token.endswith(("ss", "us", "is"))
    ):
        return token[:-1]
    return token


def tokenize(text: str) -> list[str]:
    """Lowercase, accent-fold, split into word tokens, drop stopwords."""
    folded = fold_accents(text).lower()
    return [
        _stem(token)
        for token in _TOKEN_RE.findall(folded)
        if token not in _STOPWORDS and token not in ("-", "—")
    ]


# --- Passages ---------------------------------------------------------------


@dataclass
class Passage:
    """A meaningful chunk of a note (spec §6.1 step 1)."""

    note_path: str
    note_title: str
    index: int
    text: str
    day: Optional[date] = None  # parsed from Daily/YYYY/MM/DD.md paths

    def tokens(self) -> list[str]:
        return tokenize(self.text)


def _parse_day(note_path: str) -> Optional[date]:
    match = re.search(r"(\d{4})/(\d{2})/(\d{4}-\d{2}-\d{2})\.md$", note_path)
    if not match:
        return None
    try:
        return date.fromisoformat(match.group(3))
    except ValueError:
        return None


def note_passages(note_path: str, text: str) -> list[Passage]:
    """Split one note into retrieval passages.

    Daily notes accumulate quick captures (``- 12:34 — ...`` lines); each
    becomes its own passage so a micro-entry can be cited on its own. Other
    content is split on blank lines, with the nearest preceding heading
    prepended so passages never lose their section context.
    """
    meta, body = archive.parse_note(text)
    title = archive.note_title(note_path, meta, body)
    passages: list[Passage] = []
    heading = ""
    buffer: list[str] = []

    def flush() -> None:
        chunk = "\n".join(buffer).strip()
        buffer.clear()
        if not chunk:
            return
        for line in chunk.splitlines():
            # A quick-capture line is its own micro-entry (spec §4.4).
            if _QUICK_CAPTURE_RE.match(line):
                passages.append((heading, line.strip()))
            else:
                buffer.append(line)
        remainder = "\n".join(buffer).strip()
        buffer.clear()
        if remainder:
            passages.append((heading, remainder))

    for line in body.splitlines():
        if line.startswith("#"):
            flush()
            heading = line.strip()
            buffer.append(line)
            continue
        if not line.strip():
            flush()
            continue
        buffer.append(line)
    flush()

    return [
        Passage(
            note_path=note_path,
            note_title=title,
            index=index,
            text=f"{head}\n{chunk}" if head else chunk,
            day=_parse_day(note_path),
        )
        for index, (head, chunk) in enumerate(passages)
    ]


# --- Retriever interface (spec §3.2: Khoj stays replaceable) ----------------


@dataclass
class Hit:
    note_path: str
    title: str
    snippet: str
    score: float
    passage: Optional[Passage] = field(default=None, repr=False)


class Retriever(Protocol):
    """Anything that can rank the archive against a query.

    A Khoj adapter (Phase 2) implements this protocol; ``/api/search`` and
    research mode must not care which retriever is active.
    """

    name: str

    def search(self, query: str, limit: int = 50) -> list[Hit]: ...


class SubstringRetriever:
    """Phase 1 behaviour, kept as the evaluation baseline.

    Whole-string, case-insensitive matching per note, in file-walk order —
    deliberately unranked. Its evaluation numbers are the "before" picture
    of Phase 3's search refinement.
    """

    name = "substring"

    def __init__(self, notes: Iterable[tuple[str, str]]):
        self._notes = list(notes)

    def search(self, query: str, limit: int = 50) -> list[Hit]:
        needle = query.strip().lower()
        if not needle:
            return []
        hits: list[Hit] = []
        for note_path, text in self._notes:
            position = text.lower().find(needle)
            if position == -1:
                continue
            meta, body = archive.parse_note(text)
            hits.append(
                Hit(
                    note_path=note_path,
                    title=archive.note_title(note_path, meta, body),
                    snippet=archive._snippet(
                        text, position, position + len(needle)
                    ),
                    score=0.0,
                )
            )
            if len(hits) >= limit:
                break
        return hits


class BM25Retriever:
    """Okapi BM25 over note passages, dependency-free and in-process.

    Results are collapsed to note level (best passage per note) because
    users navigate to notes; the winning passage is kept on the hit for
    snippet and citation purposes.
    """

    name = "bm25"

    def __init__(self, notes: Iterable[tuple[str, str]], k1: float = 1.5, b: float = 0.75):
        self.k1 = k1
        self.b = b
        self.passages: list[Passage] = []
        for note_path, text in notes:
            self.passages.extend(note_passages(note_path, text))
        self._doc_tokens = [passage.tokens() for passage in self.passages]
        self._doc_len = [len(tokens) for tokens in self._doc_tokens]
        self._avg_len = (
            sum(self._doc_len) / len(self._doc_len) if self._doc_len else 0.0
        )
        self._doc_freq: dict[str, int] = {}
        for tokens in self._doc_tokens:
            for term in set(tokens):
                self._doc_freq[term] = self._doc_freq.get(term, 0) + 1

    def _idf(self, term: str) -> float:
        df = self._doc_freq.get(term, 0)
        return math.log(1.0 + (len(self.passages) - df + 0.5) / (df + 0.5))

    def search(self, query: str, limit: int = 50) -> list[Hit]:
        terms = set(tokenize(query))
        if not terms:
            return []
        scores: list[float] = []
        for tokens, doc_len in zip(self._doc_tokens, self._doc_len):
            score = 0.0
            counts: dict[str, int] = {}
            for token in tokens:
                counts[token] = counts.get(token, 0) + 1
            for term in terms:
                tf = counts.get(term, 0)
                if not tf:
                    continue
                normaliser = 1.0 - self.b + self.b * (doc_len / self._avg_len) if self._avg_len else 1.0
                score += self._idf(term) * (
                    tf * (self.k1 + 1.0) / (tf + self.k1 * normaliser)
                )
            scores.append(score)
        ranked = sorted(
            (
                (score, passage)
                for score, passage in zip(scores, self.passages)
                if score > 0.0
            ),
            key=lambda pair: (-pair[0], pair[1].note_path, pair[1].index),
        )
        hits: list[Hit] = []
        seen_notes: set[str] = set()
        for score, passage in ranked:
            if passage.note_path in seen_notes:
                continue
            seen_notes.add(passage.note_path)
            hits.append(
                Hit(
                    note_path=passage.note_path,
                    title=passage.note_title,
                    snippet=_passage_snippet(passage.text, terms),
                    score=round(score, 4),
                    passage=passage,
                )
            )
            if len(hits) >= limit:
                break
        return hits


def _passage_snippet(text: str, terms: set[str]) -> str:
    """Excerpt around the first query term, accent- and case-insensitive."""
    folded = fold_accents(text).lower()
    for term in sorted(terms, key=len, reverse=True):
        position = folded.find(term)
        if position != -1:
            return archive._snippet(
                text, position, position + len(term), radius=72
            )
    return text[:144].strip()


# --- Configuration and the serving cache -------------------------------------

_RETRIEVERS: dict[tuple[str, str, str, str], Retriever] = {}


def _archive_state(root: Path) -> tuple[tuple[str, int, int], ...]:
    """Cheap change detection: (path, mtime_ns, size) for every note."""
    return tuple(
        (rel, path.stat().st_mtime_ns, path.stat().st_size)
        for path, rel in archive._iter_markdown(root)
    )


def build_retriever(root: Path, kind: Optional[str] = None) -> Retriever:
    """Build a fresh retriever over the archive (no caching).

    The evaluation harness calls this directly; serving code goes through
    :func:`get_retriever`.
    """
    kind = kind or retriever_name()
    notes = [
        (rel, path.read_text(encoding="utf-8"))
        for path, rel in archive._iter_markdown(root)
    ]
    if kind == "substring":
        return SubstringRetriever(notes)
    return BM25Retriever(notes)


def get_retriever(root: Path) -> Retriever:
    """Serving entry point: cached, rebuilt when the archive changes.

    The cache key includes the embedding model so a configuration change
    can never serve a stale index (spec §6.2: model change → re-index).
    """
    state = _archive_state(root)
    key = (str(root), retriever_name(), embedding_model(), repr(state))
    cached = _RETRIEVERS.get(key)
    if cached is not None:
        return cached
    retriever = build_retriever(root)
    # Keep the cache bounded: drop other entries for this root.
    for other in [k for k in _RETRIEVERS if k[0] == str(root)]:
        del _RETRIEVERS[other]
    _RETRIEVERS[key] = retriever
    return retriever


def status(root: Path) -> dict:
    """Retrieval configuration and index size for /api/config."""
    retriever = get_retriever(root)
    passages = getattr(retriever, "passages", None)
    return {
        "retriever": retriever.name,
        "embeddingModel": embedding_model() or None,
        "passages": len(passages) if passages is not None else None,
        "notes": len({p.note_path for p in passages})
        if passages is not None
        else None,
    }


def search(root: Path, query: str, limit: int = 50) -> list[dict]:
    """Ranked search used by ``/api/search`` (spec §10 Phase 3: refinement)."""
    return [
        {
            "path": hit.note_path,
            "title": hit.title,
            "snippet": hit.snippet,
            "score": hit.score,
        }
        for hit in get_retriever(root).search(query, limit)
    ]
