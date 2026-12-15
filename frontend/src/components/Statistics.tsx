import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api";
import type { ArchiveStats } from "../types";

function formatNumber(value: number): string {
  return value.toLocaleString("en-GB");
}

/**
 * Basic personal statistics (spec §10 Phase 4), computed by the backend in
 * one pass over the archive: totals, writing streaks, words, and the
 * most-linked notes (usually people).
 */
export default function Statistics() {
  const [stats, setStats] = useState<ArchiveStats | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .stats()
      .then((result) => {
        if (!cancelled) setStats(result);
      })
      .catch((err: Error) => {
        if (!cancelled) setError(err.message);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (error) {
    return <div className="pane error-text">{error}</div>;
  }
  if (!stats) {
    return <div className="pane muted">Loading statistics…</div>;
  }

  const maxTypeCount = Math.max(1, ...Object.values(stats.by_type));
  const byType = Object.entries(stats.by_type).sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );

  const cards: { label: string; value: string }[] = [
    { label: "notes", value: formatNumber(stats.notes) },
    { label: "daily entries", value: formatNumber(stats.daily_count) },
    { label: "words written", value: formatNumber(stats.words) },
    {
      label: "current streak",
      value: `${stats.current_streak} ${stats.current_streak === 1 ? "day" : "days"}`,
    },
    {
      label: "longest streak",
      value: `${stats.longest_streak} ${stats.longest_streak === 1 ? "day" : "days"}`,
    },
    { label: "earliest entry", value: stats.first_day ?? "—" },
  ];

  return (
    <div className="statistics">
      <div className="statgrid">
        {cards.map((card) => (
          <div key={card.label} className="statcard">
            <strong>{card.value}</strong>
            <span className="muted">{card.label}</span>
          </div>
        ))}
      </div>
      <section className="statsection">
        <h3>Notes by type</h3>
        {byType.map(([type, count]) => (
          <div key={type} className="statrow">
            <span className="statlabel">{type}</span>
            <span className="statbar-wrap">
              <span
                className="statbar"
                style={{ width: `${Math.round((count / maxTypeCount) * 100)}%` }}
              />
            </span>
            <span className="muted">{count}</span>
          </div>
        ))}
      </section>
      <section className="statsection">
        <h3>Most mentioned</h3>
        {stats.top_linked.length === 0 ? (
          <p className="muted">
            Nothing is linked yet. Mention people, ideas and projects with
            <code>[[wikilinks]]</code> and they will show up here.
          </p>
        ) : (
          <ul className="toplist">
            {stats.top_linked.map((item) => (
              <li key={item.target}>
                <Link to={`/note?path=${encodeURIComponent(item.path)}`}>
                  {item.title}
                </Link>
                <span className="muted">
                  {" "}
                  {item.count} {item.count === 1 ? "mention" : "mentions"}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
