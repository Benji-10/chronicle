import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import type { ChangeEvent, FormEvent } from "react";
import PhotoDetail from "../components/PhotoDetail";
import { api } from "../api";
import type {
  MediaPhoto,
  MediaStatus,
  PhotoSearchResult,
  TakeoutImportResult,
} from "../types";

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

function monthLabel(takenDate: string | null): string {
  if (!takenDate || takenDate.length < 7) return "Undated";
  const [year, month] = takenDate.split("-");
  return `${MONTHS[Number(month) - 1]} ${year}`;
}

function formatResult(result: TakeoutImportResult): string {
  const parts = [
    `${result.imported} imported`,
    `${result.skippedDuplicates} duplicate${result.skippedDuplicates === 1 ? "" : "s"} skipped`,
  ];
  if (result.missingMetadata > 0) {
    parts.push(`${result.missingMetadata} without metadata`);
  }
  return parts.join(", ") + ".";
}

/**
 * The photograph gallery (spec §7): the media index made visible — grouped
 * by capture month, date navigation, text/semantic search (semantic only
 * when an embedding model is configured, honestly reported), similar
 * photos, and the Takeout import (spec §7.4).
 */
export default function Photos() {
  const [params, setParams] = useSearchParams();
  const focusPhoto = params.get("photo");

  const [photos, setPhotos] = useState<MediaPhoto[] | null>(null);
  const [status, setStatus] = useState<MediaStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filterDate, setFilterDate] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<PhotoSearchResult | null>(null);
  const [searching, setSearching] = useState(false);
  const [manageOpen, setManageOpen] = useState(false);
  const [importBusy, setImportBusy] = useState(false);
  const [importResult, setImportResult] = useState<string | null>(null);
  const [importWarning, setImportWarning] = useState<string | null>(null);
  const [serverPath, setServerPath] = useState("");
  const [referenceMode, setReferenceMode] = useState(false);
  const [zipFile, setZipFile] = useState<File | null>(null);
  const zipInput = useRef<HTMLInputElement>(null);

  const refresh = useCallback(() => {
    api
      .photos({ limit: 1000 })
      .then((result) => {
        setPhotos(result.photos);
        setError(null);
      })
      .catch((err: Error) => setError(err.message));
    api
      .photoStatus()
      .then(setStatus)
      .catch(() => setStatus(null));
  }, []);

  useEffect(refresh, [refresh]);

  // Deep link: /photos?photo=<path> opens the detail overlay directly.
  useEffect(() => {
    if (focusPhoto) return;
    setSearchResults(null);
  }, [focusPhoto]);

  const visible = useMemo(() => {
    if (searchResults) return searchResults.results;
    if (!photos) return null;
    if (!filterDate) return photos;
    return photos.filter((photo) => photo.takenDate === filterDate);
  }, [photos, filterDate, searchResults]);

  const groups = useMemo(() => {
    const byMonth = new Map<string, MediaPhoto[]>();
    for (const photo of visible ?? []) {
      const key = monthLabel(photo.takenDate);
      const list = byMonth.get(key) ?? [];
      list.push(photo);
      byMonth.set(key, list);
    }
    return [...byMonth.entries()];
  }, [visible]);

  const runSearch = (event: FormEvent) => {
    event.preventDefault();
    const query = searchQuery.trim();
    if (!query || searching) return;
    setSearching(true);
    api
      .photoSearch(query)
      .then(setSearchResults)
      .catch((err: Error) => setError(err.message))
      .finally(() => setSearching(false));
  };

  const clearSearch = () => {
    setSearchQuery("");
    setSearchResults(null);
  };

  const pickZip = (event: ChangeEvent<HTMLInputElement>) => {
    setZipFile(event.target.files?.[0] ?? null);
    setImportResult(null);
    setImportWarning(null);
  };

  const uploadZip = async () => {
    if (!zipFile || importBusy) return;
    setImportBusy(true);
    setImportResult(null);
    setImportWarning(null);
    try {
      const result = await api.importTakeoutUpload(zipFile);
      setImportResult(formatResult(result));
      setImportWarning(result.warning);
      setZipFile(null);
      if (zipInput.current) zipInput.current.value = "";
      refresh();
    } catch (err) {
      setImportResult(err instanceof Error ? err.message : "Import failed");
    } finally {
      setImportBusy(false);
    }
  };

  const importFromServer = async () => {
    if (!serverPath.trim() || importBusy) return;
    setImportBusy(true);
    setImportResult(null);
    setImportWarning(null);
    try {
      const result = await api.importTakeout(serverPath.trim(), !referenceMode);
      setImportResult(formatResult(result));
      setImportWarning(result.warning);
      refresh();
    } catch (err) {
      setImportResult(err instanceof Error ? err.message : "Import failed");
    } finally {
      setImportBusy(false);
    }
  };

  const rebuild = async () => {
    if (importBusy) return;
    setImportBusy(true);
    try {
      const summary = await api.rebuildPhotos();
      setImportResult(
        `Rebuilt: ${summary.added} added, ${summary.updated} updated, ${summary.removed} removed.`,
      );
      refresh();
    } catch (err) {
      setImportResult(err instanceof Error ? err.message : "Rebuild failed");
    } finally {
      setImportBusy(false);
    }
  };

  const openPhoto = (path: string) => {
    setParams({ photo: path }, { replace: true });
  };

  return (
    <div className="photos pane">
      <div className="photos-head">
        <h2>Photographs</h2>
        <button type="button" onClick={() => setManageOpen((open) => !open)}>
          {manageOpen ? "Hide manage" : "Manage"}
        </button>
      </div>

      {manageOpen && (
        <section className="photo-manage">
          {status && (
            <p className="muted">
              {status.total} indexed ({status.external} by reference)
              {status.earliest ? ` · ${status.earliest} to ${status.latest}` : ""}
              {status.embedder.available
                ? ` · semantic search via ${status.embedder.model}`
                : " · text search only — no image embedding model configured"}
            </p>
          )}
          <div className="photo-import">
            <h4>Google Takeout import</h4>
            <div className="row-inline">
              <input
                ref={zipInput}
                type="file"
                accept=".zip"
                aria-label="Takeout zip"
                onChange={pickZip}
              />
              <button
                type="button"
                className="primary"
                disabled={!zipFile || importBusy}
                onClick={uploadZip}
              >
                Upload zip
              </button>
            </div>
            <p className="muted">
              Or import a folder or zip already on the server:
            </p>
            <div className="row-inline">
              <input
                type="text"
                placeholder="/home/user/Takeout or /srv/takeout.zip"
                value={serverPath}
                onChange={(event) => setServerPath(event.target.value)}
              />
              <label className="row-inline">
                <input
                  type="checkbox"
                  checked={referenceMode}
                  onChange={(event) => setReferenceMode(event.target.checked)}
                />
                Reference in place
              </label>
              <button
                type="button"
                disabled={!serverPath.trim() || importBusy}
                onClick={importFromServer}
              >
                Import
              </button>
            </div>
            {referenceMode && (
              <p className="muted">
                Referenced photographs are not copied: moving or deleting files
                in the original folder will break them (spec §7.5).
              </p>
            )}
          </div>
          <div className="row-inline">
            <button type="button" disabled={importBusy} onClick={rebuild}>
              Rebuild media index
            </button>
            <span className="muted">
              Re-extracts EXIF and hashes from the files in Attachments/.
            </span>
          </div>
          {importResult && <p className="muted">{importResult}</p>}
          {importWarning && <p className="error-text">{importWarning}</p>}
        </section>
      )}

      <form className="row-inline photo-tools" onSubmit={runSearch}>
        <input
          type="search"
          value={searchQuery}
          placeholder="Search photographs — filename, camera, caption…"
          onChange={(event) => setSearchQuery(event.target.value)}
        />
        <button className="primary" type="submit" disabled={searching || !searchQuery.trim()}>
          {searching ? "Searching…" : "Search"}
        </button>
        {searchResults && (
          <button type="button" onClick={clearSearch}>
            Clear
          </button>
        )}
        <label className="row-inline">
          <span className="muted">Day</span>
          <input
            type="date"
            value={filterDate}
            onChange={(event) => setFilterDate(event.target.value)}
          />
        </label>
        {filterDate && (
          <button type="button" onClick={() => setFilterDate("")}>
            All days
          </button>
        )}
      </form>

      {searchResults && !searchResults.semantic && (
        <p className="muted">
          Text matches only. Semantic image search (“photos of ramen”)
          requires an image embedding model on the server — see the
          deployment notes.
        </p>
      )}

      {error && <p className="error-text">{error}</p>}
      {!visible && !error && <p className="muted">Loading photographs…</p>}
      {visible && visible.length === 0 && !searchResults && (
        <p className="muted">
          No photographs yet. Upload pictures as attachments while writing a
          note, or import a Google Takeout export above.
        </p>
      )}
      {visible && visible.length === 0 && searchResults && (
        <p className="muted">No photograph matches.</p>
      )}

      {groups.map(([label, items]) => (
        <section className="photo-month" key={label}>
          <h3>{label}</h3>
          <div className="photo-grid">
            {items.map((photo) => (
              <button
                type="button"
                className="photo-card"
                key={photo.path}
                onClick={() => openPhoto(photo.path)}
                title={`${photo.filename}${photo.caption ? ` · ${photo.caption}` : ""}`}
              >
                <img
                  src={api.mediaUrl(photo.thumbUrl)}
                  alt={photo.caption ?? photo.filename}
                  crossOrigin="use-credentials"
                  loading="lazy"
                />
                {photo.external && <span className="photo-external">external</span>}
              </button>
            ))}
          </div>
        </section>
      ))}

      {focusPhoto && (
        <PhotoDetail
          path={focusPhoto}
          onClose={() => setParams({}, { replace: true })}
          onOpenPhoto={openPhoto}
        />
      )}
    </div>
  );
}
