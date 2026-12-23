"""Research mode (spec §6.4): comprehensive, evidence-first querying.

Top-k retrieval is not a database query. When a question needs
comprehensive results — "how many times did I play badminton this year?"
— this module runs a wider search process:

1. retrieve with the configured retriever (a wide net, not top-3),
2. expand with archive entities it detects (people, activities, projects),
3. apply date filters it detects in the question,
4. separate *cancelled plans* from recorded activities — a note about a
   badminton session that never happened is evidence, not a session,
5. return the supporting records so every claim can be inspected.

It must never invent a definitive count from an incomplete set: summaries
are phrased as "Found N recorded entries…" and every response carries
``mayBeIncomplete: true`` with an explicit disclaimer.
"""
from __future__ import annotations

import re
from datetime import date, timedelta
from pathlib import Path
from typing import Optional

from . import archive, retrieval

WIDE_NET = 200

_AGGREGATE_RE = re.compile(
    r"\bhow (many|often|much|frequently)|\bhow many times\b|\bcount\b", re.I
)
_WHEN_LAST_RE = re.compile(r"\bwhen did (i|we) last\b|\blast time\b", re.I)

_CANCELLED_RE = re.compile(
    r"\b(cancel{1,2}ed|cancellation|called (it )?off|postponed|fell through|"
    r"didn'?t (make it|happen|go|end up)|did not (happen|go)|never happened|"
    r"was (going|planning) to|had to skip|skipped)\b",
    re.I,
)

_MONTHS = {
    "january": 1, "jan": 1, "february": 2, "feb": 2, "march": 3, "mar": 3,
    "april": 4, "apr": 4, "may": 5, "june": 6, "jun": 6, "july": 7,
    "jul": 7, "august": 8, "aug": 8, "september": 9, "sep": 9,
    "october": 10, "oct": 10, "november": 11, "nov": 11,
    "december": 12, "dec": 12,
}

_ENTITY_FOLDERS = ("People", "Activities", "Projects", "Places", "Ideas")


def _entities(root: Path) -> list[dict]:
    """Indexable entities: note titles (and aliases) from entity folders."""
    entities = []
    for path, rel in archive._iter_markdown(root):
        if not rel.startswith(_ENTITY_FOLDERS):
            continue
        meta, body = archive.parse_note(path.read_text(encoding="utf-8"))
        title = archive.note_title(rel, meta, body)
        names = {title, Path(rel).stem, *archive._as_list(meta.get("aliases"))}
        tokens_list = [
            retrieval.tokenize(name) for name in names if name.strip()
        ]
        if tokens_list:
            entities.append(
                {"path": rel, "title": title, "tokens": tokens_list}
            )
    return entities


def _detect_entities(root: Path, query: str) -> list[dict]:
    """Entities whose name (or an alias) appears in the question."""
    query_tokens = set(retrieval.tokenize(query))
    found = []
    for entity in _entities(root):
        for tokens in entity["tokens"]:
            if tokens and set(tokens) <= query_tokens:
                found.append(entity)
                break
    return found


def _link_hit(retriever, root: Path, rel: str) -> retrieval.Hit:
    """A Hit for a linked note that retrieval never ranked.

    Linked notes are evidence too (spec §6.4): when a question mentions an
    entity, the detailed notes linked around it — the ones the archive
    explicitly connects — are read even when their wording never matches
    the query. The note's first indexed passage carries its date so date
    filters and "when did I last" keep working; the score stays 0 because
    ranking is not what found it.
    """
    passage = None
    if isinstance(retriever, retrieval.BM25Retriever):
        for candidate in retriever.passages:
            if candidate.note_path == rel:
                passage = candidate
                break
    meta, body = archive.parse_note((root / rel).read_text(encoding="utf-8"))
    return retrieval.Hit(
        note_path=rel,
        title=archive.note_title(rel, meta, body),
        snippet=re.sub(r"\s+", " ", body.strip())[:180],
        score=0.0,
        passage=passage,
    )


def _resolve_date_filter(
    query: str, today: date
) -> tuple[Optional[dict], list[str]]:
    """Best-effort date range implied by the question.

    Returns the filter plus the phrases consumed by it — the caller removes
    them from the lexical query so "climbing in April" searches for
    climbing and *filters* for April, instead of matching every note whose
    heading happens to contain "April".
    """
    q = query.lower()

    def period(start: date, end: date, label: str, *phrases: str) -> tuple[dict, list[str]]:
        return (
            {"from": start.isoformat(), "to": end.isoformat(), "label": label},
            list(phrases),
        )

    if "this year" in q:
        return period(date(today.year, 1, 1), today, str(today.year), "this year")
    if "this month" in q:
        return period(
            date(today.year, today.month, 1),
            today,
            today.strftime("%B %Y"),
            "this month",
        )
    if "yesterday" in q:
        day = today - timedelta(days=1)
        return period(day, day, "yesterday", "yesterday")
    if "last week" in q:
        return period(today - timedelta(days=7), today, "last week", "last week")
    month = re.search(r"\bin ([a-z]+)\b", q)
    if month and month.group(1) in _MONTHS:
        number = _MONTHS[month.group(1)]
        year = today.year if number <= today.month else today.year - 1
        start = date(year, number, 1)
        next_month = start.month % 12 + 1
        end = (
            date(year + 1, 1, 1) if next_month == 1 else date(year, next_month, 1)
        ) - timedelta(days=1)
        return period(
            start, end, start.strftime("%B %Y"), f"in {month.group(1)}"
        )
    year = re.search(r"\b(20\d{2})\b", q)
    if year:
        number = int(year.group(1))
        return period(
            date(number, 1, 1), date(number, 12, 31), str(number), year.group(1)
        )
    since = re.search(r"\bsince (\d{4}-\d{2}-\d{2})\b", q)
    if since:
        start = date.fromisoformat(since.group(1))
        return period(start, today, f"since {start.isoformat()}", since.group(0))
    return None, []


def _is_cancelled(hit: retrieval.Hit) -> bool:
    text = hit.passage.text if hit.passage else hit.snippet
    return bool(_CANCELLED_RE.search(text))


def research(
    root: Path,
    query: str,
    limit: int = 12,
    today: Optional[date] = None,
) -> dict:
    """Run the research process over the archive for one question."""
    today = today or date.today()
    query = query.strip()
    if not query:
        raise ValueError("research query is empty")

    retriever = retrieval.get_retriever(root)

    # The date phrase ("in April", "this year") becomes a *filter*, not a
    # lexical term: otherwise every April note's heading would match.
    date_filter, consumed = _resolve_date_filter(query, today)
    lexical_query = query
    for phrase in consumed:
        lexical_query = re.sub(
            re.escape(phrase), " ", lexical_query, flags=re.IGNORECASE
        )

    # 1+2: wide retrieval, then expansion through detected entities —
    # "What have I done with Quynn?" also matches notes that only link her.
    entities: list[dict] = []
    hits: dict[str, retrieval.Hit] = {}
    if retrieval.tokenize(lexical_query):
        hits = {
            hit.note_path: hit
            for hit in retriever.search(lexical_query, WIDE_NET)
        }
        entities = _detect_entities(root, lexical_query)
        for entity in entities:
            entity_terms = sorted(
                {
                    token
                    for tokens in entity["tokens"]
                    for token in tokens
                    if len(token) >= 2
                }
            )
            for hit in retriever.search(" ".join(entity_terms), WIDE_NET):
                hits.setdefault(hit.note_path, hit)
        # 2b: link-graph expansion — linked notes are read and incorporated:
        # the archive's explicit [[wikilinks]] around a detected entity are
        # evidence, even when the note's wording never matches the query
        # ("the AI reads the linked notes and incorporates them too").
        for entity in entities:
            for neighbour in archive.link_neighbours(root, entity["path"]):
                if neighbour not in hits:
                    hits[neighbour] = _link_hit(retriever, root, neighbour)
    elif date_filter and isinstance(retriever, retrieval.BM25Retriever):
        # "What did I do this year?" — pure browse by date: every daily
        # note in range is evidence; keep the note's opening passage.
        for passage in retriever.passages:
            if passage.day is not None and passage.note_path not in hits:
                hits[passage.note_path] = retrieval.Hit(
                    note_path=passage.note_path,
                    title=passage.note_title,
                    snippet=passage.text[:180].strip(),
                    score=0.0,
                    passage=passage,
                )

    # 3: date filters implied by the question.
    if date_filter:
        start = date.fromisoformat(date_filter["from"])
        end = date.fromisoformat(date_filter["to"])
        hits = {
            path: hit
            for path, hit in hits.items()
            if hit.passage and hit.passage.day and start <= hit.passage.day <= end
        }

    # Order: newest first — diary questions usually care about recency, and
    # "when did I last" answers read off the top entry.
    ordered = sorted(
        hits.values(),
        key=lambda hit: (
            -(hit.passage.day.toordinal() if hit.passage and hit.passage.day else 0),
            -hit.score,
        ),
    )

    mode = (
        "when-last"
        if _WHEN_LAST_RE.search(query)
        else "aggregate"
        if _AGGREGATE_RE.search(query)
        else "list"
    )

    entries = []
    counted = 0
    cancelled_count = 0
    for hit in ordered:
        cancelled = _is_cancelled(hit)
        day = hit.passage.day if hit.passage else None
        # Aggregate questions ("how many times did I…") count dated
        # records — occasions — while undated notes (a People or Activities
        # page mentioning badminton) stay background evidence, never
        # occasions (spec §6.4).
        counts = day is not None or mode != "aggregate"
        if cancelled:
            cancelled_count += 1
        elif counts:
            counted += 1
        entry = {
            "path": hit.note_path,
            "title": hit.title,
            "day": day.isoformat() if day else None,
            "excerpt": hit.snippet,
            "score": hit.score,
            "cancelled": cancelled,
        }
        if cancelled or len(entries) < limit:
            entries.append(entry)
    scope = f' in {date_filter["label"]}' if date_filter else ""

    if mode == "when-last":
        recorded = [entry for entry in entries if not entry["cancelled"]]
        if recorded:
            day = recorded[0]["day"]
            summary = (
                f"Most recent recorded entry matching “{query}”"
                f"{' in ' + date_filter['label'] if date_filter else ''} is {day}."
            )
        else:
            summary = f"No recorded entries matching “{query}”{scope} were found."
    elif mode == "aggregate":
        summary = (
            f"Found {counted} recorded entries matching “{query}”{scope}"
            + (
                f"; {cancelled_count} cancelled plan"
                f"{'s' if cancelled_count != 1 else ''} listed but not counted."
                if cancelled_count
                else "."
            )
        )
    else:
        summary = f"Found {counted} matching entries for “{query}”{scope}."

    return {
        "query": query,
        "mode": mode,
        "summary": summary,
        "counted": counted,
        "cancelledCount": cancelled_count,
        # Top-k retrieval can never prove completeness (spec §6.4): always
        # flag it, never present the count as the real-world total.
        "mayBeIncomplete": True,
        "disclaimer": (
            "Based on the top retrieved passages from the recorded archive; "
            "the archive may contain more (or fewer, if entries were never "
            "written down)."
        ),
        "dateFilter": date_filter,
        "entities": [entity["title"] for entity in entities],
        "entries": entries,
    }
