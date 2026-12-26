import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../api";
import ChatPanel from "../components/ChatPanel";
import ResearchPanel from "../components/ResearchPanel";
import type {
  AiStatus,
  MediaPhoto,
  PhotoSearchResult,
  SearchHit,
} from "../types";

type Mode = "notes" | "chat" | "research";

/**
 * Search across notes and photographs, chat with the archive, and run
 * durable research jobs (spec §6.4–6.5). Notes search is hybrid —
 * pgvector semantic retrieval fused with BM25 keyword ranking once the
 * backend has embeddings configured; until then it is the lexical
 * baseline, and the hint line says which is live. Chat and research are
 * gated on /api/ai/status and hide their configuration guidance inline.
 */
export default function Search() {
  const [mode, setMode] = useState<Mode>("notes");
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [photoResults, setPhotoResults] = useState<PhotoSearchResult | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [aiStatus, setAiStatus] = useState<AiStatus | null>(null);
  const navigate = useNavigate();

  useEffect(() => {
    api
      .aiStatus()
      .then(setAiStatus)
      .catch(() => setAiStatus(null));
  }, []);

  const run = async (event: FormEvent) => {
    event.preventDefault();
    const q = query.trim();
    if (!q || busy) return;
    setBusy(true);
    setError(null);
    try {
      const [notes, photos] = await Promise.all([
        api.search(q),
        api.photoSearch(q).catch(() => null),
      ]);
      setHits(notes);
      setPhotoResults(photos);
    } catch (err) {
      setHits(null);
      setPhotoResults(null);
      setError(err instanceof Error ? err.message : "The search failed.");
    } finally {
      setBusy(false);
    }
  };

  const switchMode = (next: Mode) => {
    setMode(next);
    setHits(null);
    setPhotoResults(null);
    setError(null);
  };

  const photoHits: MediaPhoto[] = photoResults?.results ?? [];
  const placeholder =
    mode === "notes" ? "e.g. ramen, badminton, Quynn…" : undefined;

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
          aria-selected={mode === "chat"}
          className={mode === "chat" ? "active" : ""}
          onClick={() => switchMode("chat")}
        >
          Chat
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

      {mode === "notes" && (
        <>
          {aiStatus && (
            <p className="muted search-engine">
              {aiStatus.embeddings.enabled
                ? `Hybrid search — semantic (${aiStatus.embeddings.model}) + keyword, answers rank the best of both.`
                : "Keyword search. Semantic search lights up once embeddings are configured on the backend (CHRONICLE_EMBEDDINGS_*)."}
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
              {busy ? "Searching…" : "Search"}
            </button>
          </form>
          {error && <p className="chat-error">{error}</p>}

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

      {mode === "chat" && <ChatPanel status={aiStatus} />}
      {mode === "research" && <ResearchPanel status={aiStatus} />}
    </div>
  );
}
