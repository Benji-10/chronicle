import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../api";
import type { MediaPhoto } from "../types";

interface DayPhotosProps {
  dateIso: string;
}

/**
 * "Photographs from this day" strip under the journal entry (spec §7.3):
 * diary dates combined with photo timestamps. The day range is adjustable
 * because photo clocks can be inaccurate or in another timezone.
 */
export default function DayPhotos({ dateIso }: DayPhotosProps) {
  const [range, setRange] = useState(1);
  const [photos, setPhotos] = useState<MediaPhoto[] | null>(null);
  const [hidden, setHidden] = useState(false);
  const navigate = useNavigate();

  useEffect(() => {
    let cancelled = false;
    setPhotos(null);
    api
      .photos({ date: dateIso, range, limit: 60 })
      .then((result) => !cancelled && setPhotos(result.photos))
      .catch(() => !cancelled && setPhotos([]));
    return () => {
      cancelled = true;
    };
  }, [dateIso, range]);

  if (hidden || photos === null || photos.length === 0) return null;

  return (
    <section className="day-photos" aria-label="Photographs from this day">
      <header>
        <h4>
          {range === 0
            ? "Photographs from this day"
            : `Photographs within ±${range} day${range > 1 ? "s" : ""}`}
        </h4>
        <div className="row-inline">
          <label className="muted" htmlFor="day-photos-range">
            Range
          </label>
          <select
            id="day-photos-range"
            value={range}
            onChange={(event) => setRange(Number(event.target.value))}
          >
            <option value={0}>Same day</option>
            <option value={1}>±1 day</option>
            <option value={3}>±3 days</option>
            <option value={7}>±7 days</option>
          </select>
          <button type="button" onClick={() => setHidden(true)}>
            Hide
          </button>
        </div>
      </header>
      <div className="photo-strip">
        {photos.map((photo) => (
          <button
            type="button"
            key={photo.path}
            onClick={() =>
              navigate(`/photos?photo=${encodeURIComponent(photo.path)}`)
            }
            title={`${photo.filename} · ${photo.takenDate ?? ""}`}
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
  );
}
