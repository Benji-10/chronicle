"""Authentication tests (spec v1.1 §3.2, §8: authenticated access in production)."""
from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from chronicle import auth
from chronicle.main import app

PASSWORD = "correct horse battery staple"

AUTH_ENV = {
    "CHRONICLE_PASSWORD": PASSWORD,
    "CHRONICLE_SESSION_SECRET": "0" * 64,
    "CHRONICLE_COOKIE_SECURE": "0",
}


@pytest.fixture(autouse=True)
def _clean_throttle():
    auth.LOGIN_THROTTLE.reset()
    yield
    auth.LOGIN_THROTTLE.reset()


@pytest.fixture()
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("CHRONICLE_ARCHIVE", str(tmp_path))
    for key, value in AUTH_ENV.items():
        monkeypatch.setenv(key, value)
    with TestClient(app) as test_client:
        yield test_client


@pytest.fixture()
def no_auth_client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("CHRONICLE_ARCHIVE", str(tmp_path))
    for key in AUTH_ENV:
        monkeypatch.delenv(key, raising=False)
    monkeypatch.delenv("CHRONICLE_SESSION_DAYS", raising=False)
    monkeypatch.delenv("CHRONICLE_COOKIE_SECURE", raising=False)
    with TestClient(app) as test_client:
        yield test_client


# --- auth disabled (localhost default) -------------------------------------


def test_session_probe_reports_auth_disabled(no_auth_client: TestClient):
    body = no_auth_client.get("/api/auth/session").json()
    assert body == {"auth_required": False, "authenticated": True}


def test_api_open_when_auth_disabled(no_auth_client: TestClient):
    assert no_auth_client.get("/api/notes").status_code == 200
    probe = no_auth_client.post("/api/auth/login", json={"password": "anything"})
    assert probe.status_code == 200
    assert probe.json()["authenticated"] is True


# --- protected surface ------------------------------------------------------


def test_protected_endpoints_require_session(client: TestClient):
    for path in ("/api/notes", "/api/config", "/api/notes/tree", "/api/search?q=x"):
        response = client.get(path)
        assert response.status_code == 401, path
        assert response.json()["detail"] == "authentication required"
    # Health and the auth endpoints stay public.
    assert client.get("/api/health").status_code == 200
    assert client.get("/api/auth/session").status_code == 200


def test_health_does_not_leak_archive_root(client: TestClient):
    body = client.get("/api/health").json()
    assert "archive_root" not in body


def test_preflight_bypasses_auth(client: TestClient):
    # CORSMiddleware sits outside AuthMiddleware, so preflights are answered
    # before auth ever sees them (this also pins the middleware order).
    response = client.options(
        "/api/notes",
        headers={
            "Origin": "http://localhost:5173",
            "Access-Control-Request-Method": "GET",
        },
    )
    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == "http://localhost:5173"
    assert response.headers["access-control-allow-credentials"] == "true"


# --- login flow -------------------------------------------------------------


def test_session_probe_reports_signed_out(client: TestClient):
    probe = client.get("/api/auth/session")
    assert probe.status_code == 200
    assert probe.json() == {"auth_required": True, "authenticated": False}


def test_login_sets_cookie_and_grants_access(client: TestClient):
    wrong = client.post("/api/auth/login", json={"password": "nope"})
    assert wrong.status_code == 401
    assert wrong.json()["detail"] == "incorrect password"

    ok = client.post("/api/auth/login", json={"password": PASSWORD})
    assert ok.status_code == 200
    assert ok.json()["authenticated"] is True
    assert "chronicle_session=" in ok.headers["set-cookie"]
    # httponly, scoped to /api, and (in this test env) not Secure
    assert "HttpOnly" in ok.headers["set-cookie"]
    assert "Path=/api" in ok.headers["set-cookie"]

    # The TestClient cookie jar now carries the session.
    assert client.get("/api/notes").status_code == 200
    assert client.get("/api/auth/session").json() == {
        "auth_required": True,
        "authenticated": True,
    }


def test_login_throttle_locks_out_after_ten_failures(client: TestClient):
    for _ in range(10):
        attempt = client.post("/api/auth/login", json={"password": "wrong"})
        assert attempt.status_code == 401
    # Even the correct password is now refused for a while.
    locked = client.post("/api/auth/login", json={"password": PASSWORD})
    assert locked.status_code == 429
    assert locked.headers["retry-after"] == "900"


def test_tampered_cookie_rejected(client: TestClient):
    client.cookies.set("chronicle_session", "v1.4102444800.Zm9vYmFy")
    assert client.get("/api/notes").status_code == 401
    client.cookies.delete("chronicle_session")


def test_expired_token_rejected(client: TestClient):
    token = auth.issue_token("0" * 64, days=-1)
    client.cookies.set("chronicle_session", token)
    assert client.get("/api/notes").status_code == 401
    client.cookies.delete("chronicle_session")


def test_logout_clears_session(client: TestClient):
    client.post("/api/auth/login", json={"password": PASSWORD})
    assert client.get("/api/notes").status_code == 200
    out = client.post("/api/auth/logout")
    assert out.status_code == 200
    assert client.get("/api/notes").status_code == 401


def test_startup_requires_secret_when_auth_enabled(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setenv("CHRONICLE_ARCHIVE", str(tmp_path))
    monkeypatch.setenv("CHRONICLE_PASSWORD", "pw")
    monkeypatch.delenv("CHRONICLE_SESSION_SECRET", raising=False)
    with pytest.raises(RuntimeError, match="CHRONICLE_SESSION_SECRET"):
        with TestClient(app):
            pass


# --- primitives -------------------------------------------------------------


def test_password_hash_roundtrip():
    encoded = auth.hash_password("hunter2")
    assert encoded.startswith("scrypt:")
    assert auth.check_password_hash("hunter2", encoded)
    assert not auth.check_password_hash("hunter3", encoded)
    assert not auth.check_password_hash("hunter2", "scrypt:32768:8:1:bad:bad")
    assert not auth.check_password_hash("hunter2", "not-even-scrypt")


def test_token_roundtrip():
    secret = "ab" * 32
    token = auth.issue_token(secret, days=30)
    assert auth.verify_token(token, secret)
    assert not auth.verify_token(token, "cd" * 32)
    assert not auth.verify_token("", secret)
    assert not auth.verify_token("garbage", secret)


def test_hash_cli_reads_stdin():
    backend_dir = Path(auth.__file__).resolve().parent.parent
    result = subprocess.run(
        [sys.executable, "-m", "chronicle.auth"],
        input="secret-pass\n",
        capture_output=True,
        text=True,
        env={**os.environ, "PYTHONPATH": str(backend_dir)},
        cwd=backend_dir,
    )
    assert result.returncode == 0, result.stderr
    line = result.stdout.strip()
    assert line.startswith("CHRONICLE_PASSWORD_HASH=scrypt:")
    assert auth.check_password_hash("secret-pass", line.split("=", 1)[1])
