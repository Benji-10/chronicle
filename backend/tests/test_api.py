"""API smoke tests for the FastAPI service."""
from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from chronicle.main import app


@pytest.fixture()
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("CHRONICLE_ARCHIVE", str(tmp_path))
    with TestClient(app) as test_client:
        yield test_client


def test_health(client: TestClient):
    response = client.get("/api/health")
    assert response.status_code == 200
    assert response.json()["status"] == "ok"


def test_daily_get_or_create(client: TestClient):
    response = client.get("/api/daily", params={"date_iso": "2026-12-12"})
    assert response.status_code == 200
    body = response.json()
    assert body["path"] == "Daily/2026/12/2026-12-12.md"
    assert "# Saturday, 12 December 2026" in body["content"]


def test_save_and_read_note(client: TestClient):
    created = client.post(
        "/api/notes", json={"path": "People/Arpit.md", "content": "# Arpit\n"}
    )
    assert created.status_code == 200
    saved = client.put(
        "/api/note",
        json={"path": "People/Arpit.md", "content": "# Arpit\n\nPlayed badminton.\n"},
    )
    assert saved.status_code == 200
    detail = client.get("/api/note", params={"path": "People/Arpit.md"})
    assert "Played badminton." in detail.json()["content"]


def test_create_conflict(client: TestClient):
    first = client.post("/api/notes", json={"path": "People/Arpit.md"})
    assert first.status_code == 200
    second = client.post("/api/notes", json={"path": "People/Arpit.md"})
    assert second.status_code == 409


def test_quick_capture_endpoint(client: TestClient):
    response = client.post(
        "/api/quick-capture", json={"text": "Met a professional badminton player"}
    )
    assert response.status_code == 200
    assert response.json()["path"].startswith("Daily/")


def test_quick_capture_honours_client_date(client: TestClient):
    # Offline captures keep their device-local date and time (spec §5.6).
    response = client.post(
        "/api/quick-capture",
        json={"text": "Evening walk", "client_date": "2026-05-05", "client_time": "21:30"},
    )
    assert response.status_code == 200
    assert response.json()["path"] == "Daily/2026/05/2026-05-05.md"
    detail = client.get("/api/note", params={"path": "Daily/2026/05/2026-05-05.md"})
    assert "21:30 — Evening walk" in detail.json()["content"]


def test_save_note_conflict_returns_409(client: TestClient):
    client.post("/api/notes", json={"path": "People/Arpit.md", "content": "# Arpit\n"})
    # Simulate a stale editor holding an old updated value.
    conflict = client.put(
        "/api/note",
        json={
            "path": "People/Arpit.md",
            "content": "# Arpit\n\nStale device.\n",
            "expected_updated": "2000-01-01T00:00:00",
        },
    )
    assert conflict.status_code == 409
    # Without an expectation the save succeeds (explicit overwrite).
    forced = client.put(
        "/api/note", json={"path": "People/Arpit.md", "content": "# Arpit\n\nFresh.\n"}
    )
    assert forced.status_code == 200


def test_related_endpoint(client: TestClient):
    client.post("/api/notes", json={"path": "People/Quynn.md", "content": "# Quynn\n"})
    client.post(
        "/api/notes",
        json={
            "path": "Projects/SRS.md",
            "content": "# SRS\n\nDiscussing with [[People/Quynn]].\n",
        },
    )
    daily = client.get("/api/daily", params={"date_iso": "2026-12-12"}).json()
    client.put(
        "/api/note",
        json={
            "path": daily["path"],
            "content": daily["content"] + "\nWalk with [[People/Quynn]].\n",
        },
    )
    related = client.get("/api/related", params={"path": daily["path"]})
    assert related.status_code == 200
    assert related.json()["outgoing"] == [
        {"path": "People/Quynn.md", "title": "Quynn"}
    ]
    assert [item["path"] for item in related.json()["related"]] == ["Projects/SRS.md"]
    missing = client.get("/api/related", params={"path": "People/Nobody.md"})
    assert missing.status_code == 404


def test_stats_endpoint(client: TestClient):
    for day in ("2026-03-01", "2026-03-02"):
        client.get("/api/daily", params={"date_iso": day})
    response = client.get("/api/stats")
    assert response.status_code == 200
    body = response.json()
    assert body["daily_count"] == 2
    assert body["first_day"] == "2026-03-01"
    assert body["words"] > 0
    assert isinstance(body["mentions"], dict)


def test_attachment_upload_and_serving(client: TestClient):
    upload = client.post(
        "/api/attachments",
        files={"file": ("garden fox.jpeg", b"jpeg-data", "image/jpeg")},
    )
    assert upload.status_code == 200
    body = upload.json()
    assert body["path"].startswith("Attachments/Photos/")
    assert body["kind"] == "image"

    served = client.get("/api/attachment", params={"path": body["path"]})
    assert served.status_code == 200
    assert served.headers["content-type"].startswith("image/jpeg")
    assert served.content == b"jpeg-data"

    escape = client.get("/api/attachment", params={"path": "../../etc/passwd"})
    assert escape.status_code == 400
    missing = client.get(
        "/api/attachment", params={"path": "Attachments/Photos/2026/nope.png"}
    )
    assert missing.status_code == 404

    markdown = client.post(
        "/api/attachments", files={"file": ("plan.md", b"# not", "text/markdown")}
    )
    assert markdown.status_code == 400


def test_search_endpoint(client: TestClient):
    client.post("/api/quick-capture", json={"text": "Ate ramen for dinner"})
    response = client.get("/api/search", params={"q": "ramen"})
    assert response.status_code == 200
    assert any("ramen" in hit["snippet"].lower() for hit in response.json())


def test_search_is_ranked_and_carries_score(client: TestClient):
    """Phase 3 search refinement: BM25 ranking with evidence scores."""
    client.post(
        "/api/notes",
        json={"path": "Daily/2026/01/2026-01-06.md",
              "content": "# Tuesday\n\nBadminton with Arpit — a great racket session.\n"},
    )
    client.post(
        "/api/notes",
        json={"path": "Daily/2026/01/2026-01-13.md",
              "content": "# Tuesday\n\nRamEN broth mentioned badminton only once.\n"},
    )
    response = client.get("/api/search", params={"q": "badminton racket session"})
    assert response.status_code == 200
    hits = response.json()
    assert hits, "expected ranked hits"
    assert hits[0]["path"] == "Daily/2026/01/2026-01-06.md"
    assert hits[0]["score"] > 0.0
    assert {"path", "title", "snippet", "score"} == set(hits[0])


def test_search_limit_and_empty_query(client: TestClient):
    assert client.get("/api/search", params={"q": "  "}).json() == []
    response = client.get("/api/search", params={"q": "the", "limit": 1})
    assert len(response.json()) <= 1


def test_research_endpoint_counts_recorded_entries(client: TestClient):
    """Spec §6.4: recorded counts, cancelled plans separated, citations."""
    client.post(
        "/api/notes",
        json={"path": "Daily/2026/05/2026-05-05.md",
              "content": "# Tuesday\n\nBadminton with Arpit — won.\n"},
    )
    client.post(
        "/api/notes",
        json={"path": "Daily/2026/05/2026-05-12.md",
              "content": "# Tuesday\n\nPlanned badminton but cancelled — court flooded.\n"},
    )
    response = client.get(
        "/api/research", params={"q": "How many times did I play badminton?"}
    )
    assert response.status_code == 200
    body = response.json()
    assert body["counted"] == 1
    assert body["cancelledCount"] == 1
    assert "1 recorded entries" in body["summary"]
    assert body["mayBeIncomplete"] is True
    paths = {entry["path"] for entry in body["entries"]}
    assert "Daily/2026/05/2026-05-12.md" in paths  # cancelled listed as evidence
    cancelled = [e for e in body["entries"] if e["cancelled"]]
    assert [e["path"] for e in cancelled] == ["Daily/2026/05/2026-05-12.md"]


def test_research_endpoint_rejects_empty_query(client: TestClient):
    assert client.get("/api/research", params={"q": " "}).status_code == 400


def test_config_reports_retrieval_configuration(client: TestClient):
    body = client.get("/api/config").json()
    assert body["retrieval"]["retriever"] == "bm25"
    assert body["retrieval"]["embeddingModel"] is None
    assert body["retrieval"]["notes"] >= 0


def test_path_escape_rejected(client: TestClient):
    response = client.get("/api/note", params={"path": "../../etc/passwd"})
    assert response.status_code == 400


def test_cors_default_allows_dev_origins(client: TestClient):
    # Default policy: the Vite dev server origins are allow-listed (spec v1.1 §3.2).
    response = client.get(
        "/api/health", headers={"Origin": "http://localhost:5173"}
    )
    assert response.headers["access-control-allow-origin"] == (
        "http://localhost:5173"
    )
    assert response.headers["access-control-allow-credentials"] == "true"


def test_cors_configurable_via_environment(
    monkeypatch: pytest.MonkeyPatch,
):
    # Once the frontend is deployed (e.g. Netlify), its origin is added via
    # CHRONICLE_CORS_ORIGINS. The middleware reads this at startup, so this
    # tests the config function directly (deployment sets the env at process
    # start).
    from chronicle import config

    monkeypatch.setenv(
        "CHRONICLE_CORS_ORIGINS",
        "https://chronicle.example.netlify.app, https://other.example",
    )
    assert config.cors_origins() == [
        "https://chronicle.example.netlify.app",
        "https://other.example",
    ]
    monkeypatch.delenv("CHRONICLE_CORS_ORIGINS")
    assert config.cors_origins() == [
        "http://localhost:5173",
        "http://127.0.0.1:5173",
    ]


def test_graph_endpoint(client: TestClient):
    client.post("/api/notes", json={"path": "Places/Paris.md", "content": "# Paris\n"})
    client.post(
        "/api/notes",
        json={"path": "People/Jane.md", "content": "# Jane\n\nLikes [[Paris]].\n"},
    )
    response = client.get("/api/graph")
    assert response.status_code == 200
    body = response.json()
    paths = {node["path"] for node in body["nodes"]}
    assert {"Places/Paris.md", "People/Jane.md"} <= paths
    assert {"source": "People/Jane.md", "target": "Places/Paris.md"} in [
        {"source": edge["source"], "target": edge["target"]}
        for edge in body["edges"]
    ]


def test_notes_endpoint_lists_headings(client: TestClient):
    created = client.post(
        "/api/notes",
        json={
            "path": "Ideas/Active/my note.md",
            "content": "# Title\n\nIntro.\n\n## Section\n",
        },
    )
    assert created.status_code == 200
    response = client.get("/api/notes")
    info = next(
        note
        for note in response.json()
        if note["path"] == "Ideas/Active/my note.md"
    )
    assert info["headings"] == ["Title", "Section"]
