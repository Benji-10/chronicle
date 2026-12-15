import { useState } from "react";
import type { FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../api";
import type { MediaPhoto, PhotoSearchResult, SearchHit } from "../types";

/**
 * Search across notes (Phase 1 text search; AI retrieval arrives with Khoj
 * in Phase 2) and photographs (Phase 5): the media index is searched in
 * parallel, and image results show alongside note results.
 */
export default function Search() {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [photoResults, setPhotoResults] = useState<PhotoSearchResult | null>(null);
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();

  const run = async (event: FormEvent) => {
    event.preventDefault();
    const q = query.trim();
    if (!q || busy) return;
    setBusy(true);
    try {
      const [notes, photos] = await Promise.all([
        api.search(q),
        api.photoSearch(q).catch(() => null),
      ]);
      setHits(notes);
      setPhotoResults(photos);
    } finally {
      setBusy(false);
    }
  };

  const photoHits: MediaPhoto[] = photoResults?.results ?? [];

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
    </div>
  );
}
