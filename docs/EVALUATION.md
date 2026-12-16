# Retrieval evaluation (Phase 3)

This document is the "tested retrieval system with known strengths and
limitations" deliverable of [Phase 3](README.md#phase-3-retrieval-evaluation)
(spec [§6.2–6.5](SPEC.md#6-ai-and-semantic-retrieval), issue #3).

Everything here runs locally with no external services. The embedding-model
benchmarking required by spec §6.2 (Khoj default vs Qwen3-Embedding-0.6B vs
BAAI/bge-m3) needs the Phase 2 VM; the harness in this phase is built so
those models drop into the same comparison — see
[Embedding benchmarking protocol](#embedding-benchmarking-protocol-phase-2).

## Methodology

**Corpus** — `backend/eval/corpus/`: 38 synthetic but realistic notes (29
daily notes across January–June 2026 plus people/activity/project notes),
seeded with the spec's own examples (Arpit, Quynn, badminton, smartwatch).
It deliberately contains:

- the same activity worded differently ("racket session" vs "badminton"),
- multilingual entries (French, German) including accent-bearing words,
- very short entries ("Chess with Quynn."),
- multi-date and multi-person situations (badminton with Arpit *and* Maya),
- cancelled plans ("Planned badminton… but he is ill — cancelled"),
- near-miss distractors (a market note that mentions a ramen stall).

**Judgments** — `backend/eval/queries.json`: 24 natural-language questions
across the spec §6.3 query types (simple, semantic, entity, aggregated)
plus the spec §6.2 evaluation criteria (multilingual, short entries,
differently worded descriptions, multi-date/multi-person) and §6.4
(cancelled plans). Every query carries per-note grades: 3 = directly
answers, 2 = relevant supporting evidence, 1 = background mention.

**Metrics** (cutoff k=10): Recall@k and Precision@k count grade ≥ 2 as
relevant; MRR@k uses the first relevant hit; nDCG@k uses the full grading
with gains 2^grade − 1.

**Run it**:

```bash
cd backend
python -m eval.run            # writes eval/reports/report.{json,md}
python -m eval.run --check    # non-zero if BM25 recall regresses below baseline
```

The `--check` guard is wired into `scripts/smoke_phase3.sh` so a future
retrieval change that performs worse than the baseline fails loudly.

## Baseline results (local lexical retrieval)

| Retriever | Recall@10 | Precision@10 | MRR@10 | nDCG@10 |
| --- | --- | --- | --- | --- |
| substring (Phase 1) | 0.079 | 0.188 | 0.208 | 0.111 |
| **bm25 (new default)** | **0.831** | **0.618** | **0.781** | **0.720** |

BM25 by category (recall@10): simple 0.897 · entity 0.972 · aggregate
0.823 · semantic 0.733 · multilingual 0.725 · multi-entity 0.800 · short
1.000 · cancelled 1.000. At k=20 recall rises to 0.919.

The headline number is the baseline's, not BM25's: **whole-string matching
recalls 8% of relevant notes for natural-language questions** because a
question like "How many times did I play badminton this year?" never
appears verbatim in a diary. That is the evidence behind upgrading
`/api/search` to BM25 (search refinement).

## Known strengths

- **Natural-language questions**: ranked term matching recovers most
  relevant notes (0.831) where substring search finds almost nothing
  (0.079).
- **Entity and date questions**: entity questions reach 0.972 recall;
  research mode resolves "in April" to a date filter and "When did I last
  see Arpit?" to the newest matching entry.
- **Same-language multilingual retrieval**: accent folding
  (`unicodedata` NFKD) makes "séance de badminton" match
  "Séance de badminton"; a German query ("Badminton gespielt") retrieves
  the German entry. Vocabulary shared across languages (badminton, ramen)
  works both ways.
- **Short entries**: the three-word "Chess with Quynn." note ranks first
  for "chess with Quynn" — BM25's length normalisation favours concise
  notes without penalising them.
- **Aggregated counting with honesty**: research mode on "How many times
  did I play badminton this year?" reports *10 recorded entries* and
  lists the 2 cancelled plans separately, never presenting them as
  sessions (spec §6.4).

## Known limitations (with the evidence)

1. **Cross-language retrieval fails.** The English query "climbing
   sessions" cannot retrieve the French note "Escalade en salle avec
   Quynn" — zero shared word forms (`climbing-cross-lingual` recall
   misses exactly that note). Lexical retrieval is bounded by vocabulary
   overlap; this is the primary case for embeddings.
2. **Vocabulary mismatch within one language.** "how did my matches go"
   retrieves nothing (`matches-win-loss` recall 0.00): the diary records
   outcomes as "won 21–15 / lost 19–21" and never uses the word
   "matches". Semantic similarity must come from embeddings (Phase 2).
3. **Top-k truncation on common terms.** "how did my racket sessions go"
   recalls 0.40 at k=10: notes without the words "racket"/"session" cannot
   be retrieved at any k by a lexical retriever, and "session" is common
   enough (climbing sessions, her first session) to fill the cutoff with
   near misses. Research mode mitigates with a wide net (k=200) and
   entity expansion.
4. **Counts are counts of entries, not of reality.** Research mode counts
   *recorded* entries; it cannot know about sessions that were never
   written down. Every response carries `mayBeIncomplete: true` and a
   disclaimer for exactly this reason (spec §6.4).

## Research mode (spec §6.4)

`GET /api/research?q=…` runs a wider process than top-k search:

1. wide-net retrieval (top 200 passages) with the configured retriever,
2. expansion through archive entities (a query mentioning Quynn also
   matches notes that only link her, via people/activity/project titles
   and aliases),
3. date phrases ("in April", "this year", "yesterday", "last week",
   "since 2026-03-01") become filters, not search terms — otherwise every
   April heading would match; a pure date question ("What did I do this
   year?") browses the range,
4. cancelled plans (cancelled / postponed / called off / never happened /
   was going to / fell through…) are flagged and excluded from counts,
5. every response includes the supporting entries — path, title, date,
   excerpt, score — so the UI can link each claim to its source note
   (spec §6.5), and `mayBeIncomplete: true` with an explicit disclaimer.

Summaries are phrased as "Found N recorded entries matching …" — never a
definitive real-world count.

## Embedding benchmarking protocol (Phase 2)

When the Oracle VM is up, benchmark each embedding configuration against
the same corpus and judgments:

1. Implement a `KhojRetriever` (or local embedding retriever) that
   satisfies the same interface as `BM25Retriever` in
   `backend/chronicle/retrieval.py` — the spec's architectural
   independence (§3.2) keeps this a drop-in change.
2. Add it to `RETRIEVERS` in `backend/eval/run.py`.
3. Compare: Khoj's default local embedding configuration,
   `qwen3-embedding-0.6b`, and `baai/bge-m3` (spec §6.2).
4. Report per category, with emphasis on the two known lexical failures:
   cross-language retrieval and vocabulary mismatch — those categories are
   where embeddings must earn their resource cost. Record local resource
   consumption (RAM, index build time) alongside the metrics.
5. On any model change, the index rebuilds (the embedding model is part of
   the retrieval cache key — spec §6.2 re-indexing rule is enforced in
   code, not by convention).

The regression guard (`--check`) should then compare the deployed model
against BM25 so the final configuration is never silently worse than the
lexical baseline it replaces.
