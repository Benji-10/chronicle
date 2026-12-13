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


def test_search_endpoint(client: TestClient):
    client.post("/api/quick-capture", json={"text": "Ate ramen for dinner"})
    response = client.get("/api/search", params={"q": "ramen"})
    assert response.status_code == 200
    assert any("ramen" in hit["snippet"].lower() for hit in response.json())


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

