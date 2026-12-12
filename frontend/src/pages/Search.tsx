import { useState } from "react";
import type { FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../api";
import type { SearchHit } from "../types";

/**
 * Plain text search for Phase 1. Natural-language AI retrieval arrives
 * with Khoj in Phase 2 (spec §6); this view will then switch to the
 * retrieval adapter without changing the rest of the app.
 */
export default function Search() {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();

  const run = async (event: FormEvent) => {
    event.preventDefault();
    if (!query.trim() || busy) return;
    setBusy(true);
    try {
      setHits(await api.search(query));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="search pane">
      <h2>Search</h2>
      <p className="muted">
        Plain text search for now — natural-language AI retrieval arrives in
        Phase 2.
      </p>
      <form onSubmit={run}>
        <input
          autoFocus
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="e.g. ramen, badminton, Quynn…"
        />
        <button
          className="primary"
          type="submit"
          disabled={busy || !query.trim()}
        >
          {busy ? "Searching…" : "Search"}
        </button>
      </form>
      {hits &&
        (hits.length === 0 ? (
          <p className="muted">No matches.</p>
        ) : (
          <ul className="results">
            {hits.map((hit) => (
              <li key={hit.path}>
                <button
                  type="button"
                  onClick={() =>
                    navigate(`/note?path=${encodeURIComponent(hit.path)}`)
                  }
                >
                  <strong>{hit.title}</strong>
                  <span className="muted path">{hit.path}</span>
                  <span className="snippet">{hit.snippet}</span>
                </button>
              </li>
            ))}
          </ul>
        ))}
    </div>
  );
}
