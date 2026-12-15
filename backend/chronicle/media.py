"""Media index for photographs (spec §7): EXIF, indexing, retrieval, import.

The Markdown archive stays the source of truth; this module maintains a
derived, fully rebuildable index in ``System/Index/media.db`` (SQLite, no
server) covering every photograph inside ``Attachments/`` plus any photos
imported *by reference* from a server folder (spec §7.5 — flagged as
external, served read-only, and warned about in the UI).

Capture timestamps are resolved in priority order:

1. Takeout metadata (``photoTakenTime``) when the photo was imported from
   Google Takeout (spec §7.4).
2. EXIF ``DateTimeOriginal`` — the camera's own clock, naive local time.
3. File modification time.

Because EXIF timestamps are naive and Takeout timestamps are UTC, date-based
retrieval (spec §7.3) accepts a configurable day range so skewed clocks and
timezone shifts still surface the right photographs.
"""
from __future__ import annotations

import json
import re
import shutil
import sqlite3
import struct
import tempfile
import uuid
from contextlib import closing
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from PIL import Image, UnidentifiedImageError

from . import archive, vision

IMAGE_SUFFIXES = {
    ".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".tiff", ".tif",
    ".heic", ".heif", ".avif",
}
THUMB_SIZES = (256, 512)

_SCHEMA = """
CREATE TABLE IF NOT EXISTS media (
    path TEXT PRIMARY KEY,
    external INTEGER NOT NULL DEFAULT 0,
    filename TEXT NOT NULL,
    suffix TEXT NOT NULL,
    size INTEGER NOT NULL,
    mtime REAL NOT NULL,
    sha256 TEXT NOT NULL,
    dhash TEXT,
    embedding BLOB,
    emb_model TEXT,
    taken_at TEXT,
    taken_source TEXT,
    taken_date TEXT,
    width INTEGER,
    height INTEGER,
    make TEXT,
    model TEXT,
    latitude REAL,
    longitude REAL,
    caption TEXT,
    exif TEXT,
    indexed_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
"""

_MEDIA_COLUMNS = (
    "path, external, filename, suffix, size, mtime, sha256, dhash, embedding, "
    "emb_model, taken_at, taken_source, taken_date, width, height, make, model, "
    "latitude, longitude, caption, exif, indexed_at"
)


def _db_path(root: Path) -> Path:
    return root / "System" / "Index" / "media.db"


def _connect(root: Path) -> sqlite3.Connection:
    path = _db_path(root)
    path.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(path, timeout=10)
    connection.row_factory = sqlite3.Row
    connection.executescript(_SCHEMA)
    return connection


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


# ---------------------------------------------------------------------------
# EXIF extraction


def _rational(value) -> float | None:
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    try:
        return float(value)  # Pillow's IFDRational subclasses float
    except (TypeError, ValueError):
        pass
    try:
        number, denominator = value
        return float(number) / float(denominator)
    except (TypeError, ValueError, ZeroDivisionError):
        return None


def _gps_coordinate(raw, ref: str | None) -> float | None:
    """Degrees/minutes/seconds tuple + hemisphere reference -> decimal."""
    if not raw:
        return None
    try:
        parts = [_rational(part) for part in raw]
    except TypeError:
        return None
    if any(part is None for part in parts):
        return None
    degrees = 0.0
    factor = 1.0
    for part in parts:
        degrees += part * factor  # type: ignore[operator]
        factor /= 60.0
    if ref in ("S", "W") and degrees > 0:
        degrees = -degrees
    return degrees


def _parse_exif_datetime(raw: str | None) -> str | None:
    if not raw:
        return None
    try:
        return datetime.strptime(raw, "%Y:%m:%d %H:%M:%S").isoformat()
    except ValueError:
        return None


def _extract_image_meta(path: Path) -> dict:
    """Width/height, camera and capture time from EXIF; never raises."""
    info: dict = {"width": None, "height": None, "taken_at": None,
                  "make": None, "model": None, "latitude": None,
                  "longitude": None, "exif": None}
    try:
        with Image.open(path) as image:
            info["width"], info["height"] = image.size
            exif = image.getexif()
    except (UnidentifiedImageError, OSError, ValueError):
        return info
    if not exif:
        return info

    def _text(tag: int) -> str | None:
        value = exif.get(tag)
        return str(value).strip() if value else None

    info["make"] = _text(271)
    info["model"] = _text(272)
    selected: dict = {}
    if info["make"]:
        selected["Make"] = info["make"]
    if info["model"]:
        selected["Model"] = info["model"]

    taken = _parse_exif_datetime(_text(306))
    exif_ifd = exif.get_ifd(0x8769)
    original = _parse_exif_datetime(exif_ifd.get(36867))
    if original:
        taken = original
        selected["DateTimeOriginal"] = original
    if taken:
        info["taken_at"] = taken

    for tag, name in ((33437, "FNumber"), (34855, "ISOSpeedRatings"),
                      (37386, "FocalLength")):
        value = exif_ifd.get(tag)
        if value is not None:
            number = _rational(value)
            selected[name] = number if number is not None else str(value)

    gps_ifd = exif.get_ifd(0x8825)
    latitude = _gps_coordinate(gps_ifd.get(2), gps_ifd.get(1))
    longitude = _gps_coordinate(gps_ifd.get(4), gps_ifd.get(3))
    if latitude is not None and longitude is not None and not (
        latitude == 0.0 and longitude == 0.0
    ):
        info["latitude"] = latitude
        info["longitude"] = longitude

    if selected:
        info["exif"] = json.dumps(selected, ensure_ascii=False)
    return info


# ---------------------------------------------------------------------------
# Indexing


def _pack_embedding(vector: list[float]) -> bytes:
    return struct.pack(f"<{len(vector)}f", *vector)


def _unpack_embedding(blob: bytes | None) -> list[float] | None:
    if not blob:
        return None
    count = len(blob) // 4
    return list(struct.unpack(f"<{count}f", blob))


def index_file(
    root: Path,
    path: str,
    *,
    external: bool = False,
    taken_at: str | None = None,
    taken_source: str | None = None,
    caption: str | None = None,
    latitude: float | None = None,
    longitude: float | None = None,
) -> dict:
    """(Re)index one photograph. *path* is archive-relative, or absolute for
    externally referenced files. Caller-provided values (Takeout metadata)
    take precedence over EXIF, which takes precedence over the file clock.
    """
    absolute = Path(path) if external else archive.safe_join(root, path)
    if not absolute.is_file():
        raise FileNotFoundError(f"not a photograph: {path}")
    stat = absolute.stat()
    sha = vision.sha256_of(absolute)
    meta = _extract_image_meta(absolute)
    dhash = vision.dhash(absolute)

    source = taken_source or ("exif" if meta["taken_at"] else "file")
    resolved_taken = taken_at or meta["taken_at"]
    if not resolved_taken:
        resolved_taken = datetime.fromtimestamp(
            stat.st_mtime, tz=timezone.utc
        ).isoformat(timespec="seconds")

    with closing(_connect(root)) as db:
        previous = db.execute(
            "SELECT sha256, embedding, emb_model FROM media WHERE path = ?",
            (path,),
        ).fetchone()
        embedding_blob = None
        emb_model = None
        model_name = vision.embedding_model_name()
        if model_name:
            if (
                previous
                and previous["sha256"] == sha
                and previous["emb_model"] == model_name
                and previous["embedding"]
            ):
                embedding_blob = previous["embedding"]
            else:
                vector = vision.embed_images([absolute])[0]
                if vector:
                    embedding_blob = _pack_embedding(vector)
            if embedding_blob:
                emb_model = model_name
        db.execute(
            """
            INSERT OR REPLACE INTO media (
                path, external, filename, suffix, size, mtime, sha256, dhash,
                embedding, emb_model, taken_at, taken_source, taken_date,
                width, height, make, model, latitude, longitude, caption,
                exif, indexed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                path, int(external), absolute.name, absolute.suffix.lower(),
                stat.st_size, stat.st_mtime, sha, dhash, embedding_blob,
                emb_model, resolved_taken, source, resolved_taken[:10],
                meta["width"], meta["height"], meta["make"], meta["model"],
                latitude if latitude is not None else meta["latitude"],
                longitude if longitude is not None else meta["longitude"],
                caption, meta["exif"], _now(),
            ),
        )
        db.commit()
    return _photo_summary(root, path)


def scan_media(root: Path, rebuild: bool = False) -> dict:
    """Incrementally index every image under Attachments/ (spec §7.1).

    With *rebuild* the index is wiped first: the media index can always be
    reconstructed from the files themselves. Returns change counts.
    """
    with closing(_connect(root)) as db:
        if rebuild:
            db.execute("DELETE FROM media WHERE external = 0")
            db.execute("DELETE FROM meta WHERE key = 'last_scan'")
            db.commit()
        known: dict[str, tuple[float, int]] = {
            row["path"]: (row["mtime"], row["size"])
            for row in db.execute(
                "SELECT path, mtime, size FROM media WHERE external = 0"
            )
        }

    attachments = root / "Attachments"
    existing: set[str] = set()
    added = updated = 0
    if attachments.is_dir():
        for absolute in sorted(attachments.rglob("*")):
            if not absolute.is_file() or absolute.suffix.lower() not in IMAGE_SUFFIXES:
                continue
            rel = absolute.relative_to(root).as_posix()
            existing.add(rel)
            stat = absolute.stat()
            if not rebuild and known.get(rel) == (stat.st_mtime, stat.st_size):
                continue
            try:
                was_known = rel in known
                index_file(root, rel)
                added += 0 if was_known else 1
                updated += 1 if was_known else 0
            except Exception:  # noqa: BLE001 — one bad file must not stop the scan
                continue

    removed = 0
    with closing(_connect(root)) as db:
        for row in db.execute(
            "SELECT path FROM media WHERE external = 0"
        ).fetchall():
            if row["path"] not in existing:
                db.execute("DELETE FROM media WHERE path = ?", (row["path"],))
                removed += 1
        db.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('last_scan', ?)",
            (_now(),),
        )
        db.commit()
    return {"added": added, "updated": updated, "removed": removed}


# ---------------------------------------------------------------------------
# Queries


def _photo_summary(root: Path, path: str) -> dict:
    """One indexed photo as returned by the API (without linked notes)."""
    with closing(_connect(root)) as db:
        row = db.execute(
            f"SELECT {_MEDIA_COLUMNS} FROM media WHERE path = ?", (path,)
        ).fetchone()
    if row is None:
        raise FileNotFoundError(f"not in the media index: {path}")
    return _row_to_photo(row)


def _row_to_photo(row: sqlite3.Row) -> dict:
    from urllib.parse import quote

    photo = {
        "path": row["path"],
        "external": bool(row["external"]),
        "filename": row["filename"],
        "size": row["size"],
        "takenAt": row["taken_at"],
        "takenDate": row["taken_date"],
        "takenSource": row["taken_source"],
        "width": row["width"],
        "height": row["height"],
        "make": row["make"],
        "model": row["model"],
        "latitude": row["latitude"],
        "longitude": row["longitude"],
        "caption": row["caption"],
        "sha256": row["sha256"],
        "hasEmbedding": bool(row["embedding"]),
        "url": f"/api/attachment?path={quote(row['path'], safe='')}",
        "thumbUrl": f"/api/photo/thumb?path={quote(row['path'], safe='')}&size=512",
    }
    if row["exif"]:
        try:
            photo["exif"] = json.loads(row["exif"])
        except json.JSONDecodeError:
            pass
    return photo


def list_media(
    root: Path,
    *,
    date_iso: str | None = None,
    range_days: int = 0,
    limit: int = 500,
    offset: int = 0,
) -> tuple[list[dict], int]:
    """Photographs ordered newest-first; optionally filtered around a date
    (spec §7.3: the range is configurable to absorb clock and timezone
    skew)."""
    with closing(_connect(root)) as db:
        if date_iso:
            try:
                day = date.fromisoformat(date_iso)
            except ValueError as exc:
                raise ValueError(f"invalid date: {date_iso}") from exc
            first = (day - timedelta(days=range_days)).isoformat()
            last = (day + timedelta(days=range_days)).isoformat()
            where = "taken_date BETWEEN ? AND ?"
            params: list = [first, last]
        else:
            where = "1 = 1"
            params = []
        total = db.execute(
            f"SELECT COUNT(*) AS count FROM media WHERE {where}", params
        ).fetchone()["count"]
        rows = db.execute(
            f"SELECT {_MEDIA_COLUMNS} FROM media WHERE {where} "
            "ORDER BY (taken_date IS NULL), taken_date DESC, path "
            "LIMIT ? OFFSET ?",
            [*params, limit, offset],
        ).fetchall()
    return [_row_to_photo(row) for row in rows], total


def photo_status(root: Path) -> dict:
    with closing(_connect(root)) as db:
        row = db.execute(
            "SELECT COUNT(*) AS total, "
            "SUM(external) AS external, MIN(taken_date) AS earliest, "
            "MAX(taken_date) AS latest, "
            "SUM(embedding IS NOT NULL) AS embedded "
            "FROM media"
        ).fetchone()
        last_scan = db.execute(
            "SELECT value FROM meta WHERE key = 'last_scan'"
        ).fetchone()
    model = vision.embedding_model_name()
    return {
        "total": row["total"] or 0,
        "external": row["external"] or 0,
        "embedded": row["embedded"] or 0,
        "earliest": row["earliest"],
        "latest": row["latest"],
        "lastScan": last_scan["value"] if last_scan else None,
        "embedder": {"available": bool(model), "model": model},
    }


def similar_media(root: Path, path: str, limit: int = 12) -> list[dict]:
    """Visually similar photographs (spec §7.2).

    Uses semantic embeddings when an embedder is configured; otherwise falls
    back to perceptual-hash similarity, which still finds near-duplicates
    and lightly edited copies.
    """
    target = _indexed_or_index(root, path)
    results: list[tuple[float, dict]] = []
    with closing(_connect(root)) as db:
        target_embedding = _unpack_embedding(target["embedding"])
        rows = db.execute(
            f"SELECT {_MEDIA_COLUMNS} FROM media WHERE path != ?", (path,)
        ).fetchall()
    for row in rows:
        if target_embedding and row["emb_model"] == target["emb_model"]:
            score = vision.cosine_similarity(
                target_embedding, _unpack_embedding(row["embedding"]) or []
            )
        else:
            score = vision.dhash_similarity(target["dhash"], row["dhash"])
        if score is None:
            continue
        if score >= 0.5:
            results.append((score, _row_to_photo(row)))
    results.sort(key=lambda item: item[0], reverse=True)
    return [photo for _, photo in results[:limit]]


def search_media(root: Path, query: str, limit: int = 50) -> dict:
    """Search photographs by text (filename, caption, camera), and — when an
    image embedder is configured — semantically by visual content (spec §7.2
    "find photographs of ramen"). Without an embedder the response says so;
    the UI must show text-only results honestly (spec §6.4)."""
    needle = f"%{query.strip()}%"
    matches: dict[str, tuple[float, dict]] = {}
    with closing(_connect(root)) as db:
        rows = db.execute(
            f"SELECT {_MEDIA_COLUMNS} FROM media "
            "WHERE filename LIKE ? OR caption LIKE ? OR make LIKE ? "
            "OR model LIKE ?",
            (needle, needle, needle, needle),
        ).fetchall()
    term = query.strip().lower()
    for row in rows:
        filename = row["filename"].lower()
        stem = filename.rsplit(".", 1)[0]
        if stem == term:
            score = 1.0  # the photograph is literally named that
        elif term in filename:
            score = 0.75
        else:
            score = 0.6  # caption or camera match
        matches[row["path"]] = (score, _row_to_photo(row))

    semantic = False
    query_vector = vision.embed_text(query)
    if query_vector:
        with closing(_connect(root)) as db:
            rows = db.execute(
                f"SELECT {_MEDIA_COLUMNS} FROM media WHERE embedding IS NOT NULL"
            ).fetchall()
        for row in rows:
            score = vision.cosine_similarity(
                query_vector, _unpack_embedding(row["embedding"]) or []
            )
            if score < 0.2:
                continue
            photo = _row_to_photo(row)
            if row["path"] in matches:
                matches[row["path"]] = (max(matches[row["path"]][0], score), photo)
            else:
                matches[row["path"]] = (score, photo)
        semantic = True

    ordered = sorted(
        matches.values(),
        key=lambda item: (-item[0], item[1]["filename"]),
    )
    return {
        "semantic": semantic,
        "results": [photo for _, photo in ordered[:limit]],
    }


def linked_notes(root: Path, path: str) -> list[dict]:
    """Notes that embed or link to a photograph (spec §7.1 "associated
    notes"). Both full paths and bare filenames resolve, matching how the
    editor inserts embeds."""
    filename = Path(path).name
    notes: list[dict] = []
    for note_path, rel in archive._iter_markdown(root):
        text = note_path.read_text(encoding="utf-8")
        for match in archive.WIKILINK_RE.finditer(text):
            target = (match.group(1) or "").strip()
            if not target:
                continue
            if not (
                target == path
                or target == filename
                or path.endswith(f"/{target}")
            ):
                continue
            meta, body = archive.parse_note(text)
            # An embed ("![[…]]") is distinguished from a plain link by the
            # exclamation mark just before the wikilink match.
            embedded = match.start() > 0 and text[match.start() - 1] == "!"
            notes.append(
                {
                    "path": rel,
                    "title": archive.note_title(rel, meta, body),
                    "embed": embedded,
                }
            )
            break
    return notes


def _indexed_or_index(root: Path, path: str) -> sqlite3.Row:
    """The index row for *path*, indexing it first if it is unknown (e.g. a
    file placed into Attachments/ out-of-band)."""
    with closing(_connect(root)) as db:
        row = db.execute(
            f"SELECT {_MEDIA_COLUMNS} FROM media WHERE path = ?", (path,)
        ).fetchone()
    if row is None:
        if path.startswith("/"):
            raise FileNotFoundError(f"not in the media index: {path}")
        index_file(root, path)
        with closing(_connect(root)) as db:
            row = db.execute(
                f"SELECT {_MEDIA_COLUMNS} FROM media WHERE path = ?", (path,)
            ).fetchone()
    if row is None:
        raise FileNotFoundError(f"not a photograph: {path}")
    return row


def get_photo(root: Path, path: str) -> dict:
    row = _indexed_or_index(root, path)
    photo = _row_to_photo(row)
    photo["notes"] = linked_notes(root, path)
    return photo


# ---------------------------------------------------------------------------
# Serving helpers


def open_external(root: Path, path: str) -> Path:
    """Serve an externally referenced photograph (spec §7.5).

    Only files present in the media index as external references are
    servable — arbitrary paths are refused, so the attachment endpoint
    never becomes a general file reader.
    """
    with closing(_connect(root)) as db:
        row = db.execute(
            "SELECT path FROM media WHERE external = 1 AND path = ?", (path,)
        ).fetchone()
    if row is None:
        raise ValueError(f"not an indexed external photograph: {path}")
    absolute = Path(path)
    if not absolute.is_file():
        raise FileNotFoundError(f"external photograph is missing: {path}")
    return absolute


def thumbnail(root: Path, path: str, size: int) -> Path:
    """Cached thumbnail for gallery grids; falls back to the original when
    the image cannot be decoded. Cached under System/Index/thumbs/ keyed by
    content hash, so entries stay valid across re-indexing."""
    if size not in THUMB_SIZES:
        size = 512
    with closing(_connect(root)) as db:
        row = db.execute(
            "SELECT sha256 FROM media WHERE path = ?", (path,)
        ).fetchone()
    if row is None:
        raise FileNotFoundError(f"not in the media index: {path}")
    source = Path(path) if path.startswith("/") else archive.safe_join(root, path)
    cache = root / "System" / "Index" / "thumbs" / f"{row['sha256']}_{size}.jpg"
    if cache.is_file():
        return cache
    try:
        with Image.open(source) as image:
            image = image.convert("RGB")
            image.thumbnail((size, size))
            cache.parent.mkdir(parents=True, exist_ok=True)
            image.save(cache, "JPEG", quality=78)
        return cache
    except (UnidentifiedImageError, OSError, ValueError):
        return source


# ---------------------------------------------------------------------------
# Google Takeout import (spec §7.4)


def _takeout_metadata(source: Path, image_name: str) -> dict:
    """Parse the companion JSON Google exports beside each photograph.

    Google may truncate both filenames; when the exact ``<image>.json`` is
    absent, the longest JSON whose base is a prefix of the image name wins.
    """
    folder = source.parent
    exact = folder / f"{image_name}.json"
    candidates: list[tuple[int, Path]] = []
    if exact.is_file():
        candidates.append((len(image_name) + 5, exact))
    else:
        lowered = image_name.lower()
        for candidate in folder.glob("*.json"):
            base = candidate.name[:-5].lower()  # without '.json'
            if base and lowered.startswith(base):
                candidates.append((len(base), candidate))
    if not candidates:
        return {}
    candidates.sort(reverse=True)
    try:
        data = json.loads(candidates[0][1].read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return {}
    if not isinstance(data, dict):
        return {}

    taken = None
    photo_time = data.get("photoTakenTime") or {}
    if isinstance(photo_time, dict):
        raw = photo_time.get("formatted")
        if isinstance(raw, str):
            try:
                taken = datetime.fromisoformat(raw.replace("Z", "+00:00"))
            except ValueError:
                taken = None
        if taken is None and photo_time.get("timestamp"):
            try:
                taken = datetime.fromtimestamp(
                    int(photo_time["timestamp"]), tz=timezone.utc
                )
            except (TypeError, ValueError, OSError):
                taken = None
    if taken is None:
        return {}

    geo = data.get("geoData") or data.get("geoDataExif") or {}
    latitude = geo.get("latitude") if isinstance(geo, dict) else None
    longitude = geo.get("longitude") if isinstance(geo, dict) else None
    if latitude == 0.0 and longitude == 0.0:
        latitude = longitude = None

    caption = " ".join(
        part for part in (data.get("title"), data.get("description"))
        if isinstance(part, str) and part.strip()
    ).strip() or None
    return {
        "taken_at": taken.astimezone(timezone.utc)
        .replace(microsecond=0)
        .isoformat(),
        "latitude": latitude,
        "longitude": longitude,
        "caption": caption,
    }


def _existing_hashes(root: Path) -> set[str]:
    with closing(_connect(root)) as db:
        return {
            row["sha256"]
            for row in db.execute("SELECT sha256 FROM media").fetchall()
        }


def import_takeout(root: Path, source: Path, *, copy: bool = True) -> dict:
    """Import a Google Takeout folder (extracted, or a .zip path).

    copy=True (default): photographs move into ``Attachments/Photos/<year>``
    named by their capture year — the self-contained archive mode. copy=False
    indexes them in place as external references; Chronicle then depends on
    the original folder staying put (spec §7.5 warning), which the API
    response repeats back for the UI to display.
    """
    if source.suffix.lower() == ".zip":
        staging = root / "System" / "Index" / f".takeout-{uuid.uuid4().hex}"
        staging.mkdir(parents=True)
        try:
            shutil.unpack_archive(source, staging)
            return import_takeout(root, staging, copy=copy)
        finally:
            shutil.rmtree(staging, ignore_errors=True)
    if not source.is_dir():
        raise FileNotFoundError(f"Takeout source is not a folder: {source}")

    scan_media(root)
    known_hashes = _existing_hashes(root)
    imported: list[dict] = []
    skipped_duplicates = 0
    missing_metadata = 0
    for absolute in sorted(source.rglob("*")):
        if not absolute.is_file() or absolute.suffix.lower() not in IMAGE_SUFFIXES:
            continue
        metadata = _takeout_metadata(absolute, absolute.name)
        if not metadata:
            missing_metadata += 1
        sha = vision.sha256_of(absolute)
        if sha in known_hashes:
            skipped_duplicates += 1
            continue

        if copy:
            year = (metadata.get("taken_at") or "")[:4] or str(date.today().year)
            stem = re.sub(r"[^A-Za-z0-9._-]+", "-", Path(absolute.name).stem).strip("-.")
            stem = stem or "photo"
            directory = root / "Attachments" / "Photos" / year
            directory.mkdir(parents=True, exist_ok=True)
            destination = directory / f"{stem}{absolute.suffix.lower()}"
            counter = 2
            while destination.exists():
                destination = directory / f"{stem}-{counter}{absolute.suffix.lower()}"
                counter += 1
            shutil.copy2(absolute, destination)
            rel = destination.relative_to(root).as_posix()
        else:
            rel = str(absolute.resolve())

        try:
            photo = index_file(
                root,
                rel,
                external=not copy,
                taken_at=metadata.get("taken_at"),
                taken_source="takeout" if metadata else None,
                caption=metadata.get("caption"),
                latitude=metadata.get("latitude"),
                longitude=metadata.get("longitude"),
            )
        except (FileNotFoundError, ValueError, sqlite3.Error):
            continue
        known_hashes.add(sha)
        imported.append(photo)

    return {
        "imported": len(imported),
        "skippedDuplicates": skipped_duplicates,
        "missingMetadata": missing_metadata,
        "external": not copy,
        "photos": imported,
        "warning": (
            "Imported by reference: moving, renaming or deleting files in the "
            "original folder will break these photographs (spec §7.5)."
            if not copy
            else None
        ),
    }
