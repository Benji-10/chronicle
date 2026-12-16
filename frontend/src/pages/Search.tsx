import { useState } from "react";
import type { FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../api";
import type {
  MediaPhoto,
  PhotoSearchResult,
  ResearchResult,
  SearchHit,
} from "../types";

type Mode = "notes" | "research";

/**
 * Search across notes and photographs, plus research mode (Phase 3, spec
 * §6.4–6.5): ask a question, get an evidence-first answer whose summary
 * counts only *recorded* entries, separates cancelled plans, and links
 * every supporting record to its source note. Semantic embedding retrieval
 * arrives with Khoj in Phase 2; until then both modes are lexical (BM25).
 */
export default function Search() {
  const [mode, setMode] = useState<Mode>("notes");
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [photoResults, setPhotoResults] = useState<PhotoSearchResult | null>(
    null,
  );
  const [research, setResearch] = useState<ResearchResult | null>(null);
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();

  const run = async (event: FormEvent) => {
    event.preventDefault();
    const q = query.trim();
    if (!q || busy) return;
    setBusy(true);
    try {
      if (mode === "research") {
        setResearch(await api.research(q));
      } else {
        const [notes, photos] = await Promise.all([
          api.search(q),
          api.photoSearch(q).catch(() => null),
        ]);
        setHits(notes);
        setPhotoResults(photos);
      }
    } finally {
      setBusy(false);
    }
  };

  const switchMode = (next: Mode) => {
    setMode(next);
    setHits(null);
    setResearch(null);
    setPhotoResults(null);
  };

  const photoHits: MediaPhoto[] = photoResults?.results ?? [];
  const placeholder =
    mode === "research"
      ? "e.g. How many times did I play badminton this year?"
      : "e.g. ramen, badminton, Quynn…";

  return (
    <div className="search pane">
      <h2>Search</h2>
      <div className="mode-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={mode === "notes"}
          className={mode === "notes" ? "active" : ""}
          onClick={() => switchMode("notes")}
        >
          Notes
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === "research"}
          className={mode === "research" ? "active" : ""}
          onClick={() => switchMode("research")}
        >
          Research
        </button>
      </div>
      {mode === "research" && (
        <p className="muted">
          Ask a question — answers count only recorded entries, list
          cancelled plans separately, and link every supporting note.
        </p>
      )}
      <form onSubmit={run}>
        <input
          autoFocus
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={placeholder}
        />
        <button
          className="primary"
          type="submit"
          disabled={busy || !query.trim()}
        >
          {busy
            ? mode === "research"
              ? "Researching…"
              : "Searching…"
            : mode === "research"
              ? "Ask"
              : "Search"}
        </button>
      </form>

      {mode === "notes" && (
        <>
          {photoHits.length > 0 && (
            <section className="search-photos">
              <h3>Photographs</h3>
              {photoResults && !photoResults.semantic && (
                <p className="muted">
                  Filename and camera matches. Visual content search needs an
                  embedding model on the server.
                </p>
              )}
              <div className="photo-strip">
                {photoHits.slice(0, 12).map((photo) => (
                  <button
                    type="button"
                    key={photo.path}
                    onClick={() =>
                      navigate(`/photos?photo=${encodeURIComponent(photo.path)}`)
                    }
                    title={photo.filename}
                  >
                    <img
                      src={api.mediaUrl(photo.thumbUrl)}
                      alt={photo.filename}
                      crossOrigin="use-credentials"
                      loading="lazy"
                    />
                  </button>
                ))}
              </div>
            </section>
          )}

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
        </>
      )}

      {research && (
        <section className="research-result">
          <p className="research-summary">{research.summary}</p>
          <p className="muted research-disclaimer">{research.disclaimer}</p>
          {research.entities.length > 0 && (
            <p className="muted research-entities">
              Entities: {research.entities.join(", ")}
            </p>
          )}
          {research.entries.length === 0 ? (
            <p className="muted">No supporting entries found.</p>
          ) : (
            <ul className="research-entries">
              {research.entries.map((entry) => (
                <li key={entry.path} className={entry.cancelled ? "cancelled" : ""}>
                  <button
                    type="button"
                    onClick={() =>
                      navigate(`/note?path=${encodeURIComponent(entry.path)}`)
                    }
                  >
                    <span className="research-entry-head">
                      {entry.day && (
                        <span className="research-day">{entry.day}</span>
                      )}
                      <strong>{entry.title}</strong>
                      {entry.cancelled && (
                        <span className="badge-cancelled">
                          cancelled — not counted
                        </span>
                      )}
                    </span>
                    <span className="snippet">{entry.excerpt}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
