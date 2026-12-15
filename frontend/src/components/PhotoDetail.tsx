import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../api";
import type { MediaPhoto, MediaPhotoDetail } from "../types";

interface PhotoDetailProps {
  path: string;
  onClose: () => void;
  /** Switch the modal to another photograph (e.g. from the similar strip). */
  onOpenPhoto: (path: string) => void;
}

function formatBytes(size: number): string {
  if (size >= 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(size / 1024))} kB`;
}

function formatTaken(taken: string | null): string {
  if (!taken) return "unknown";
  return taken.replace("T", " ").replace(/\+00:00$/, " UTC");
}

/**
 * The photograph detail overlay (spec §7.1): preview, preserved EXIF
 * metadata, the notes linking here, and visually similar photographs.
 */
export default function PhotoDetail({ path, onClose, onOpenPhoto }: PhotoDetailProps) {
  const [detail, setDetail] = useState<MediaPhotoDetail | null>(null);
  const [similar, setSimilar] = useState<MediaPhoto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const navigate = useNavigate();

  useEffect(() => {
    let cancelled = false;
    setDetail(null);
    setError(null);
    api
      .photo(path)
      .then((d) => !cancelled && setDetail(d))
      .catch((err: Error) => !cancelled && setError(err.message));
    api
      .similarPhotos(path)
      .then((s) => !cancelled && setSimilar(s))
      .catch(() => !cancelled && setSimilar([]));
    return () => {
      cancelled = true;
    };
  }, [path]);

  const copyEmbed = async () => {
    try {
      await navigator.clipboard.writeText(`![[${path}]]`);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard access denied: the embed syntax stays visible below.
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal photo-detail" onClick={(e) => e.stopPropagation()}>
        <button type="button" className="photo-close" aria-label="Close" onClick={onClose}>
          ×
        </button>
        {error && <p className="error-text">{error}</p>}
        {!detail && !error && <p className="muted">Loading photograph…</p>}
        {detail && (
          <>
            <div className="photo-figure">
              <img
                src={api.mediaUrl(detail.url)}
                alt={detail.caption ?? detail.filename}
                crossOrigin="use-credentials"
                loading="lazy"
              />
            </div>
            <h3>{detail.caption ?? detail.filename}</h3>
            <dl className="photo-meta">
              <div>
                <dt>Taken</dt>
                <dd>
                  {formatTaken(detail.takenAt)}{" "}
                  <span className="muted">({detail.takenSource ?? "file"} clock)</span>
                </dd>
              </div>
              <div>
                <dt>Camera</dt>
                <dd>
                  {[detail.make, detail.model].filter(Boolean).join(" ") || "unknown"}
                </dd>
              </div>
              <div>
                <dt>Dimensions</dt>
                <dd>
                  {detail.width && detail.height
                    ? `${detail.width} × ${detail.height}`
                    : "unknown"}
                </dd>
              </div>
              <div>
                <dt>Size</dt>
                <dd>{formatBytes(detail.size)}</dd>
              </div>
              {detail.latitude !== null && detail.longitude !== null && (
                <div>
                  <dt>Location</dt>
                  <dd>
                    <a
                      href={`https://www.openstreetmap.org/?mlat=${detail.latitude}&mlon=${detail.longitude}#map=15/${detail.latitude}/${detail.longitude}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {detail.latitude.toFixed(4)}, {detail.longitude.toFixed(4)}
                    </a>
                  </dd>
                </div>
              )}
              {detail.exif && Object.keys(detail.exif).length > 0 && (
                <div>
                  <dt>EXIF</dt>
                  <dd className="muted">
                    {Object.entries(detail.exif)
                      .map(([key, value]) => `${key}: ${value}`)
                      .join(" · ")}
                  </dd>
                </div>
              )}
              <div>
                <dt>Stored</dt>
                <dd className="muted">
                  {detail.external ? "external reference" : detail.path}
                </dd>
              </div>
            </dl>
            <div className="photo-actions">
              <button type="button" onClick={copyEmbed}>
                {copied ? "Copied" : "Copy Markdown embed"}
              </button>
              <a
                className="button-link"
                href={api.mediaUrl(detail.url)}
                target="_blank"
                rel="noreferrer"
              >
                Open original
              </a>
            </div>
            {detail.notes.length > 0 && (
              <section className="photo-section">
                <h4>In notes</h4>
                <ul>
                  {detail.notes.map((note) => (
                    <li key={note.path}>
                      <button
                        type="button"
                        onClick={() => navigate(`/note?path=${encodeURIComponent(note.path)}`)}
                      >
                        {note.title}
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            {similar.length > 0 && (
              <section className="photo-section">
                <h4>Visually similar</h4>
                <div className="photo-strip">
                  {similar.map((photo) => (
                    <button
                      type="button"
                      key={photo.path}
                      onClick={() => onOpenPhoto(photo.path)}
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
          </>
        )}
      </div>
    </div>
  );
}
