"""Phase 3 evaluation runner (spec §6.2, §10 Phase 3).

Compares retrievers against the golden corpus and its graded judgments:

    cd backend && python -m eval.run                 # print + write reports
    cd backend && python -m eval.run --k 10          # other cutoff
    cd backend && python -m eval.run --check         # non-zero on regression

Reports land in ``eval/reports/`` (report.json + report.md). The exit
code of ``--check`` is 0 only while the default retriever's recall@k is
at least the baseline's — the guard that keeps Phase 3's search
refinement from regressing.
"""
from __future__ import annotations

import argparse
import json
import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

from chronicle import retrieval

from . import metrics

EVAL_DIR = Path(__file__).resolve().parent
CORPUS = EVAL_DIR / "corpus"
QUERIES_PATH = EVAL_DIR / "queries.json"

RETRIEVERS = ("substring", "bm25")  # baseline first, refined second


def load_queries() -> list[dict]:
    data = json.loads(QUERIES_PATH.read_text(encoding="utf-8"))
    return data["queries"]


def run(k: int) -> dict:
    queries = load_queries()
    report: dict = {
        "generated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "k": k,
        "corpus": {"notes": None, "passages": None},
        "retrievers": {},
    }
    for name in RETRIEVERS:
        retriever = retrieval.build_retriever(CORPUS, name)
        if report["corpus"]["notes"] is None and isinstance(
            retriever, retrieval.BM25Retriever
        ):
            report["corpus"] = {
                "notes": len({p.note_path for p in retriever.passages}),
                "passages": len(retriever.passages),
            }
        per_query: dict[str, dict] = {}
        categories: dict[str, list[dict]] = defaultdict(list)
        for item in queries:
            ranked = [
                hit.note_path for hit in retriever.search(item["query"], limit=k)
            ]
            scores = metrics.evaluate(ranked, item["relevant"], k)
            per_query[item["id"]] = {"ranked": ranked, **scores}
            scores_with_meta = {
                **scores,
                "category": item["category"],
                "id": item["id"],
            }
            categories[item["category"]].append(scores_with_meta)

        overall = {
            metric: round(metrics.mean([q[metric] for q in per_query.values()]), 4)
            for metric in ("recall", "precision", "mrr", "ndcg")
        }
        report["retrievers"][name] = {
            "overall": overall,
            "categories": {
                category: {
                    "queries": len(entries),
                    **{
                        metric: round(
                            metrics.mean([entry[metric] for entry in entries]), 4
                        )
                        for metric in ("recall", "precision", "mrr", "ndcg")
                    },
                }
                for category, entries in sorted(categories.items())
            },
            "queries": per_query,
        }
    return report


def _markdown(report: dict) -> str:
    k = report["k"]
    lines = [
        "# Phase 3 retrieval evaluation report",
        "",
        f"Generated: {report['generated']} · cutoff k={k} · "
        f"corpus: {report['corpus']['notes']} notes, "
        f"{report['corpus']['passages']} passages",
        "",
        "Metrics at the cutoff; recall/precision count grade >= 2 as "
        "relevant, nDCG uses full grades.",
        "",
        "| Retriever | Recall@k | Precision@k | MRR@k | nDCG@k |",
        "| --- | --- | --- | --- | --- |",
    ]
    for name, data in report["retrievers"].items():
        o = data["overall"]
        lines.append(
            f"| {name} | {o['recall']:.3f} | {o['precision']:.3f} "
            f"| {o['mrr']:.3f} | {o['ndcg']:.3f} |"
        )
    for name, data in report["retrievers"].items():
        lines += ["", f"## {name} — by category", "",
                  "| Category | Queries | Recall@k | Precision@k | MRR@k | nDCG@k |",
                  "| --- | --- | --- | --- | --- | --- |"]
        for category, row in data["categories"].items():
            lines.append(
                f"| {category} | {row['queries']} | {row['recall']:.3f} "
                f"| {row['precision']:.3f} | {row['mrr']:.3f} | {row['ndcg']:.3f} |"
            )
        weak = [
            (qid, q["recall"])
            for qid, q in data["queries"].items()
            if q["recall"] < 0.5
        ]
        if weak:
            lines += ["", f"Queries with recall@{k} < 0.5:"]
            lines += [f"- {qid} ({recall:.2f})" for qid, recall in weak]
    lines.append("")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--k", type=int, default=10)
    parser.add_argument("--out", type=Path, default=EVAL_DIR / "reports")
    parser.add_argument(
        "--check",
        action="store_true",
        help="exit non-zero if the refined retriever's recall@k falls "
        "below the baseline's",
    )
    args = parser.parse_args(argv)

    report = run(args.k)
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / "report.json").write_text(
        json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    (args.out / "report.md").write_text(_markdown(report), encoding="utf-8")

    print(f"k={report['k']}  corpus={report['corpus']['notes']} notes")
    for name, data in report["retrievers"].items():
        o = data["overall"]
        print(
            f"  {name:<10} recall={o['recall']:.3f} precision={o['precision']:.3f} "
            f"mrr={o['mrr']:.3f} ndcg={o['ndcg']:.3f}"
        )
    print(f"reports written to {args.out}")

    if args.check:
        baseline, refined = RETRIEVERS[0], RETRIEVERS[-1]
        base_recall = report["retrievers"][baseline]["overall"]["recall"]
        best_recall = report["retrievers"][refined]["overall"]["recall"]
        if best_recall < base_recall:
            print(
                f"REGRESSION: {refined} recall@{report['k']} "
                f"({best_recall:.3f}) < {baseline} ({base_recall:.3f})",
                file=sys.stderr,
            )
            return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
