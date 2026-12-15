"""Photograph integration tests (spec §7, Phase 5).

Covers the media index (EXIF extraction, incremental scan, rebuild),
date-based retrieval, perceptual similarity, text search, and Google
Takeout import — including reference-mode imports (spec §7.5) and the
degraded (no-embedder) visual search path, which is what ships by default.
"""
from __future__ import annotations

import io
import json
import zipfile
from datetime import date, datetime, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from chronicle import media, vision
from chronicle.main import app


@pytest.fixture()
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("CHRONICLE_ARCHIVE", str(tmp_path))
    with TestClient(app) as test_client:
        yield test_client


def make_jpeg(
    color: tuple[int, int, int],
    size: tuple[int, int] = (64, 48),
    *,
    taken: str | None = None,
    gps: tuple[float, float] | None = None,
    pattern: str = "flat",
) -> bytes:
    """A small JPEG, optionally carrying EXIF capture time and GPS.

    ``pattern`` builds real image structure: dHash records the *sign* of
    horizontal brightness changes, so smooth gradients all hash alike —
    high-contrast vertical stripes give distinctive, stable hashes.
    """
    width, height = size
    if pattern == "stripes":
        image = Image.new("RGB", size)
        for x in range(width):
            for y in range(height):
                bright = (x // 8) % 2 == 0
                image.putpixel((x, y), (230, 230, 230) if bright else (20, 20, 20))
    elif pattern == "half":
        image = Image.new("RGB", size)
        for x in range(width):
            for y in range(height):
                bright = x < width // 2
                image.putpixel((x, y), (230, 230, 230) if bright else (20, 20, 20))
    else:
        image = Image.new("RGB", size, color)
    exif = Image.Exif()
    if taken:
        exif_ifd = exif.get_ifd(0x8769)
        exif_ifd[36867] = taken  # DateTimeOriginal
    exif[271] = "TestCam"
    exif[272] = "Model X"
    if gps:
        lat, lon = gps
        gps_ifd = exif.get_ifd(0x8825)
        gps_ifd[1] = "N" if lat >= 0 else "S"
        gps_ifd[2] = [abs(lat), 0.0, 0.0]
        gps_ifd[3] = "E" if lon >= 0 else "W"
        gps_ifd[4] = [abs(lon), 0.0, 0.0]
    buffer = io.BytesIO()
    image.save(buffer, "JPEG", exif=exif)
    return buffer.getvalue()


def place_jpeg(
    archive_root: Path,
    rel_path: str,
    color: tuple[int, int, int],
    **kwargs,
) -> str:
    path = archive_root / rel_path
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(make_jpeg(color, **kwargs))
    return rel_path


# ---------------------------------------------------------------------------
# EXIF extraction


def test_exif_extraction(tmp_path: Path):
    rel = place_jpeg(
        tmp_path,
        "Attachments/Photos/2026/tokyo.jpg",
        (180, 60, 40),
        taken="2026:07:15 18:42:11",
        gps=(35.65, 139.7),
    )
    photo = media.index_file(tmp_path, rel)
    assert photo["takenAt"] == "2026-07-15T18:42:11"
    assert photo["takenSource"] == "exif"
    assert photo["takenDate"] == "2026-07-15"
    assert photo["make"] == "TestCam"
    assert photo["model"] == "Model X"
    assert photo["width"] == 64 and photo["height"] == 48
    assert abs(photo["latitude"] - 35.65) < 1e-4
    assert abs(photo["longitude"] - 139.7) < 1e-4
    assert photo["exif"]["DateTimeOriginal"] == "2026-07-15T18:42:11"


def test_dhash_similarity(tmp_path: Path):
    # A re-saved copy of the same photograph (the real near-duplicate case)
    # shares its perceptual hash; an unrelated image does not.
    scene = place_jpeg(
        tmp_path, "Attachments/Photos/2026/scene.jpg", (200, 30, 30),
        pattern="stripes",
    )
    copy = place_jpeg(
        tmp_path, "Attachments/Photos/2026/scene-copy.jpg", (200, 30, 30),
        pattern="stripes",
    )
    other = place_jpeg(
        tmp_path, "Attachments/Photos/2026/other.jpg", (30, 30, 200),
        pattern="half",
    )
    media.scan_media(tmp_path)

    hash_a = vision.dhash(tmp_path / scene)
    hash_b = vision.dhash(tmp_path / copy)
    hash_c = vision.dhash(tmp_path / other)
    assert vision.dhash_similarity(hash_a, hash_b) == 1.0
    assert vision.dhash_similarity(hash_a, hash_c) < 0.5

    similar = media.similar_media(tmp_path, scene, limit=10)
    assert [photo["path"] for photo in similar] == [copy]
    similar_other = media.similar_media(tmp_path, other, limit=10)
    assert scene not in [photo["path"] for photo in similar_other]


# ---------------------------------------------------------------------------
# Indexing, scan, rebuild


def test_scan_picks_up_out_of_band_files(tmp_path: Path):
    place_jpeg(tmp_path, "Attachments/Photos/2026/garden.jpg", (10, 200, 90))
    summary = media.scan_media(tmp_path)
    assert summary["added"] == 1
    photos, total = media.list_media(tmp_path)
    assert total == 1
    assert photos[0]["filename"] == "garden.jpg"

    # Deleting the file removes it from the index on the next scan.
    (tmp_path / "Attachments/Photos/2026/garden.jpg").unlink()
    summary = media.scan_media(tmp_path)
    assert summary["removed"] == 1
    _, total = media.list_media(tmp_path)
    assert total == 0


def test_rebuild_wipes_and_reindexes(tmp_path: Path):
    place_jpeg(tmp_path, "Attachments/Photos/2026/garden.jpg", (10, 200, 90))
    media.scan_media(tmp_path)
    db = media._db_path(tmp_path)
    assert db.is_file()
    summary = media.scan_media(tmp_path, rebuild=True)
    assert summary["added"] == 1
    _, total = media.list_media(tmp_path)
    assert total == 1
    status = media.photo_status(tmp_path)
    assert status["total"] == 1
    assert status["lastScan"]


def test_upload_endpoint_indexes_image(client: TestClient, tmp_path: Path):
    response = client.post(
        "/api/attachments",
        files={"file": ("pic.jpg", make_jpeg((9, 99, 199), taken="2026:03:02 10:00:00"), "image/jpeg")},
    )
    assert response.status_code == 200
    rel = response.json()["path"]
    assert rel.startswith("Attachments/Photos/")
    photos = client.get("/api/photos").json()
    assert photos["total"] == 1
    assert photos["photos"][0]["path"] == rel
    assert photos["photos"][0]["takenAt"] == "2026-03-02T10:00:00"
    # Source-of-truth check: without an embedder, status reports dHash-only.
    status = client.get("/api/photos/status").json()
    assert status["embedder"]["available"] is False


# ---------------------------------------------------------------------------
# Date-based retrieval (spec §7.3)


def test_date_retrieval_with_range(tmp_path: Path):
    place_jpeg(
        tmp_path, "Attachments/Photos/2026/on-day.jpg", (1, 1, 1),
        taken="2026:07:15 12:00:00",
    )
    place_jpeg(
        tmp_path, "Attachments/Photos/2026/near-day.jpg", (2, 2, 2),
        taken="2026:07:17 09:00:00",
    )
    place_jpeg(
        tmp_path, "Attachments/Photos/2026/far-day.jpg", (3, 3, 3),
        taken="2026:07:25 09:00:00",
    )
    media.scan_media(tmp_path)

    exact, total = media.list_media(tmp_path, date_iso="2026-07-15")
    assert total == 1
    assert exact[0]["filename"] == "on-day.jpg"

    ranged, total = media.list_media(
        tmp_path, date_iso="2026-07-15", range_days=2
    )
    assert total == 2
    assert {photo["filename"] for photo in ranged} == {"on-day.jpg", "near-day.jpg"}

    with pytest.raises(ValueError):
        media.list_media(tmp_path, date_iso="15-07-2026")


# ---------------------------------------------------------------------------
# Search and linked notes


def test_text_search_and_linked_notes(tmp_path: Path):
    rel = place_jpeg(tmp_path, "Attachments/Photos/2026/ramen.jpg", (240, 180, 60))
    media.scan_media(tmp_path)

    result = media.search_media(tmp_path, "ramen")
    assert result["semantic"] is False
    assert [photo["filename"] for photo in result["results"]] == ["ramen.jpg"]

    note = tmp_path / "Daily/2026/07/2026-07-15.md"
    note.parent.mkdir(parents=True, exist_ok=True)
    note.write_text(
        "# Saturday\n\nLunch with ramen.\n\n![[Attachments/Photos/2026/ramen.jpg]]\n",
        encoding="utf-8",
    )
    detail = media.get_photo(tmp_path, rel)
    assert detail["notes"] == [
        {"path": "Daily/2026/07/2026-07-15.md", "title": "Saturday", "embed": True}
    ]

    # A bare-filename embed also resolves (Obsidian-style).
    note.write_text("Dinner too.\n\n![[ramen.jpg]]\n", encoding="utf-8")
    assert media.linked_notes(tmp_path, rel)[0]["embed"] is True


def test_thumbnail_generation(tmp_path: Path):
    rel = place_jpeg(tmp_path, "Attachments/Photos/2026/big.jpg", (5, 5, 5), size=(1200, 900))
    media.scan_media(tmp_path)
    thumb = media.thumbnail(tmp_path, rel, 512)
    assert thumb.is_file()
    with Image.open(thumb) as image:
        assert max(image.size) <= 512
    # Second call hits the cache and returns the same file.
    assert media.thumbnail(tmp_path, rel, 512) == thumb


# ---------------------------------------------------------------------------
# Google Takeout import (spec §7.4)


def takeout_zip(images: dict[str, bytes], metadata: dict[str, dict]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as bundle:
        for name, data in images.items():
            bundle.writestr(f"Google Photos/Trip/{name}", data)
        for name, meta in metadata.items():
            bundle.writestr(f"Google Photos/Trip/{name}.json", json.dumps(meta))
    return buffer.getvalue()


def test_takeout_import_from_upload(client: TestClient, tmp_path: Path):
    taken = {
        "timestamp": "1499311200",
        "formatted": "2017-07-06T04:40:00.000Z",
    }
    # Google truncates JSON filenames for long image names; the second
    # photo's metadata uses the truncated form.
    payload = takeout_zip(
        {
            "IMG_0001.JPG": make_jpeg((10, 20, 30)),
            "A Very Long Photograph Name Indeed (1).JPG": make_jpeg((40, 50, 60)),
            "no-metadata.JPG": make_jpeg((70, 80, 90)),
        },
        {
            "IMG_0001.JPG": {
                "title": "IMG_0001.JPG",
                "description": "Kyoto lantern shop",
                "photoTakenTime": taken,
                "geoData": {"latitude": 35.01, "longitude": 135.77},
            },
            "A Very Long Photograph Name Inde": {
                "title": "A Very Long Photograph Name Indeed (1).JPG",
                "photoTakenTime": taken,
            },
        },
    )
    response = client.post(
        "/api/photos/import/takeout-upload",
        files={"file": ("takeout.zip", payload, "application/zip")},
    )
    assert response.status_code == 200
    result = response.json()
    assert result["imported"] == 3
    assert result["skippedDuplicates"] == 0
    assert result["missingMetadata"] == 1
    assert result["warning"] is None

    # Capture year (2017) decides the destination folder; without metadata
    # the current year is the fallback.
    assert {
        photo["path"] for photo in result["photos"]
    } == {
        "Attachments/Photos/2017/IMG_0001.jpg",
        "Attachments/Photos/2017/A-Very-Long-Photograph-Name-Indeed-1.jpg",
        f"Attachments/Photos/{date.today().year}/no-metadata.jpg",
    }
    by_name = {photo["filename"]: photo for photo in result["photos"]}
    assert by_name["IMG_0001.jpg"]["takenSource"] == "takeout"
    assert by_name["IMG_0001.jpg"]["takenAt"] == "2017-07-06T04:40:00+00:00"
    assert by_name["IMG_0001.jpg"]["caption"] == "IMG_0001.JPG Kyoto lantern shop"
    assert by_name["IMG_0001.jpg"]["latitude"] == 35.01
    # Truncated-name match still found the capture time.
    assert (
        by_name["A-Very-Long-Photograph-Name-Indeed-1.jpg"]["takenSource"]
        == "takeout"
    )
    # Without metadata the file clock is the fallback source.
    assert by_name["no-metadata.jpg"]["takenSource"] == "file"

    photos = client.get("/api/photos").json()
    assert photos["total"] == 3

    # Re-import: everything dedupes by content hash.
    again = client.post(
        "/api/photos/import/takeout-upload",
        files={"file": ("takeout.zip", payload, "application/zip")},
    ).json()
    assert again["imported"] == 0
    assert again["skippedDuplicates"] == 3


def test_takeout_reference_import(client: TestClient, tmp_path: Path):
    source = tmp_path / "takeout-dir"
    (source / "Google Photos").mkdir(parents=True)
    (source / "Google Photos" / "IMG_9001.JPG").write_bytes(
        make_jpeg((90, 10, 10), taken="2019:01:02 03:04:05")
    )
    (source / "Google Photos" / "IMG_9001.JPG.json").write_text(
        json.dumps(
            {
                "title": "IMG_9001.JPG",
                "photoTakenTime": {
                    "timestamp": "1546403045",
                    "formatted": "2019-01-02T03:04:05.000Z",
                },
            }
        ),
        encoding="utf-8",
    )

    response = client.post(
        "/api/photos/import/takeout",
        json={"source_path": str(source), "copy_files": False},
    )
    assert response.status_code == 200
    result = response.json()
    assert result["external"] is True
    assert "break these photographs" in result["warning"]
    assert len(result["photos"]) == 1
    photo = result["photos"][0]
    assert photo["external"] is True
    assert Path(photo["path"]).is_absolute()

    # External photos are servable, and only via the index (no arbitrary
    # file reads through the attachment endpoint).
    served = client.get("/api/attachment", params={"path": photo["path"]})
    assert served.status_code == 200
    assert served.content[:2] == b"\xff\xd8"  # JPEG magic

    missing = client.get(
        "/api/attachment", params={"path": str(tmp_path / "does-not-exist.jpg")}
    )
    assert missing.status_code == 400

    # The reference import did not copy anything into the archive.
    assert not (tmp_path / "Attachments/Photos/2019").exists()
    # Rebuilding keeps external references: they are not part of the
    # Attachments/ walk.
    client.post("/api/photos/rebuild")
    photos = client.get("/api/photos").json()
    assert photos["total"] == 1
    assert photos["photos"][0]["external"] is True


def test_takeout_upload_rejects_non_zip(client: TestClient):
    response = client.post(
        "/api/photos/import/takeout-upload",
        files={"file": ("notes.txt", b"hello", "text/plain")},
    )
    assert response.status_code == 400
    assert ".zip" in response.json()["detail"]


def test_takeout_server_path_must_be_absolute(client: TestClient):
    response = client.post(
        "/api/photos/import/takeout",
        json={"source_path": "relative/path", "copy_files": True},
    )
    assert response.status_code == 400
    assert "absolute" in response.json()["detail"]


# ---------------------------------------------------------------------------
# API listing + status + photo detail


def test_photos_endpoint_and_detail(client: TestClient, tmp_path: Path):
    rel = place_jpeg(
        tmp_path, "Attachments/Photos/2026/pic.jpg", (30, 30, 30),
        taken="2026:07:15 08:00:00",
    )
    listing = client.get(
        "/api/photos", params={"date_iso": "2026-07-15", "range": 1}
    ).json()
    assert listing["total"] == 1
    photo = listing["photos"][0]
    assert photo["url"].startswith("/api/attachment?path=")
    assert photo["thumbUrl"].startswith("/api/photo/thumb?path=")

    detail = client.get("/api/photo", params={"path": rel}).json()
    assert detail["path"] == rel
    assert detail["notes"] == []

    thumb = client.get("/api/photo/thumb", params={"path": rel})
    assert thumb.status_code == 200
    assert thumb.headers["content-type"].startswith("image/")

    similar = client.get("/api/photos/similar", params={"path": rel}).json()
    assert similar == []

    status = client.get("/api/photos/status").json()
    assert status["total"] == 1
    assert status["embedder"]["available"] is False


def test_photo_endpoint_404_for_unknown(client: TestClient):
    assert client.get(
        "/api/photo", params={"path": "Attachments/Photos/2026/nope.jpg"}
    ).status_code == 404
