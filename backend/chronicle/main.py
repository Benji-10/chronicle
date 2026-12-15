"""Chronicle backend: a FastAPI service over the Markdown archive.

Development: run with
    uvicorn chronicle.main:app --reload --app-dir backend

Single-process mode: build the frontend (npm run build) and the backend
serves it from frontend/dist at http://localhost:8000.

Deployment (Phase 2, spec v1.1 §3.3): run behind a reverse proxy with TLS,
with the deployed frontend's origin allow-listed via CHRONICLE_CORS_ORIGINS.
The frontend reaches this API exclusively over HTTPS with a configurable
base URL (frontend VITE_API_BASE_URL).

Authentication (spec §8: authenticated access in production) is enabled by
setting CHRONICLE_PASSWORD_HASH (or CHRONICLE_PASSWORD for local testing)
plus CHRONICLE_SESSION_SECRET; see chronicle/auth.py. With no password
configured the API stays open — the localhost-development default.
"""
from __future__ import annotations

import logging
import mimetypes
from contextlib import asynccontextmanager
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, File, HTTPException, Request, Response, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel

from . import archive, auth
from .auth import AuthMiddleware
from .config import DEFAULT_FOLDERS, archive_root, cors_origins, load_settings

FRONTEND_DIST = Path(__file__).resolve().parents[2] / "frontend" / "dist"


@asynccontextmanager
async def lifespan(_app: FastAPI):
    if auth.auth_enabled() and not auth.session_secret():
        raise RuntimeError(
            "CHRONICLE_SESSION_SECRET is required when authentication is "
            "enabled (openssl rand -hex 32)"
        )
    archive.init_archive(archive_root())
    logging.getLogger("chronicle").info(
        "authentication %s", "enabled" if auth.auth_enabled() else "disabled"
    )
    yield


app = FastAPI(title="Chronicle", version="0.1.0", lifespan=lifespan)

# Auth first, CORS second: in Starlette the middleware added LAST is the
# outermost layer, so CORSMiddleware must come second — preflight OPTIONS
# requests are then answered by CORSMiddleware directly and never reach
# auth, and 401 responses still carry the CORS headers the browser needs.
# Origins are an explicit allow-list (never "*") because the API uses
# credentials; see config.cors_origins (spec v1.1 §3.2, §8).
app.add_middleware(AuthMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=cors_origins(),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def _root() -> Path:
    return archive_root()


@app.get("/api/health")
def health() -> dict:
    # Public (used by the keep-alive probe); deliberately minimal — the
    # archive location is only reported to authenticated callers via
    # /api/config.
    return {"status": "ok", "app": "Chronicle", "version": "0.1.0"}


# --- Authentication (spec §8: authenticated access in production) --------


class LoginBody(BaseModel):
    password: str


@app.post("/api/auth/login")
def login(body: LoginBody, request: Request, response: Response) -> dict:
    if not auth.auth_enabled():
        return {"auth_required": False, "authenticated": True}
    client_ip = request.client.host if request.client else "unknown"
    if not auth.LOGIN_THROTTLE.allowed(client_ip):
        raise HTTPException(
            status_code=429,
            detail="too many failed attempts; wait a few minutes",
            headers={"Retry-After": "900"},
        )
    if not auth.verify_password(body.password):
        auth.LOGIN_THROTTLE.register_failure(client_ip)
        raise HTTPException(status_code=401, detail="incorrect password")
    token = auth.issue_token(auth.session_secret(), auth.session_days())
    response.set_cookie(
        auth.SESSION_COOKIE, token, **auth.session_cookie_kwargs()
    )
    expires_at = datetime.now(timezone.utc) + timedelta(days=auth.session_days())
    return {
        "auth_required": True,
        "authenticated": True,
        "expires_at": expires_at.isoformat(),
    }


@app.get("/api/auth/session")
def auth_session(request: Request) -> dict:
    """Session probe used by the frontend on load (drives the sign-in gate)."""
    if not auth.auth_enabled():
        return {"auth_required": False, "authenticated": True}
    token = request.cookies.get(auth.SESSION_COOKIE, "")
    secret = auth.session_secret()
    authenticated = bool(secret) and auth.verify_token(token, secret)
    return {"auth_required": True, "authenticated": authenticated}


@app.post("/api/auth/logout")
def auth_logout(response: Response) -> dict:
    response.delete_cookie(auth.SESSION_COOKIE, path="/api")
    return {"authenticated": False}


@app.get("/api/config")
def get_config() -> dict:
    return {
        "archive_root": str(_root()),
        "folders": DEFAULT_FOLDERS,
        "settings": load_settings(_root()),
    }


@app.get("/api/notes")
def get_notes() -> list[dict]:
    return archive.list_notes(_root())


@app.get("/api/notes/tree")
def get_tree() -> dict:
    return archive.folder_tree(_root())


@app.get("/api/note")
def get_note(path: str) -> dict:
    try:
        return archive.read_note(_root(), path)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


class SaveNoteBody(BaseModel):
    path: str
    content: str
    expected_updated: Optional[str] = None


@app.put("/api/note")
def save_note(body: SaveNoteBody) -> dict:
    try:
        return archive.write_note(
            _root(), body.path, body.content, body.expected_updated
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except archive.NoteConflict as exc:
        # Surfaced, never silently overwritten (spec §5.6): the client shows
        # both versions and the user decides.
        raise HTTPException(status_code=409, detail=str(exc)) from exc


class CreateNoteBody(BaseModel):
    path: str
    content: str = ""
    meta: Optional[dict] = None


@app.post("/api/notes")
def create_note(body: CreateNoteBody) -> dict:
    try:
        return archive.create_note(_root(), body.path, body.content, body.meta)
    except FileExistsError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


class RenameNoteBody(BaseModel):
    old_path: str
    new_path: str


@app.post("/api/notes/rename")
def rename_note(body: RenameNoteBody) -> dict:
    try:
        return archive.rename_note(_root(), body.old_path, body.new_path)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except FileExistsError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/daily")
def get_daily(date_iso: Optional[str] = None) -> dict:
    try:
        day = date.fromisoformat(date_iso) if date_iso else date.today()
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=f"invalid date: {date_iso}") from exc
    rel = archive.ensure_daily_note(_root(), day)
    return archive.read_note(_root(), rel)


class QuickCaptureBody(BaseModel):
    text: str
    destination: Optional[str] = None
    # Client-device date/time (spec §5.6): the current day follows the
    # device, not the server; offline-queued captures keep their original
    # timestamps. Optional and validated server-side.
    client_date: Optional[str] = None
    client_time: Optional[str] = None


@app.post("/api/quick-capture")
def quick_capture(body: QuickCaptureBody) -> dict:
    try:
        return archive.quick_capture(
            _root(),
            body.text,
            body.destination,
            body.client_date,
            body.client_time,
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/backlinks")
def get_backlinks(path: str) -> list[dict]:
    if not archive.safe_join(_root(), path).is_file():
        raise HTTPException(status_code=404, detail=f"note not found: {path}")
    return archive.backlinks(_root(), path)


@app.get("/api/broken-links")
def get_broken_links() -> list[dict]:
    return archive.broken_links(_root())


@app.get("/api/related")
def get_related(path: str) -> dict:
    """Related-note discovery (spec §10 Phase 4): outgoing and co-linked notes."""
    if not archive.safe_join(_root(), path).is_file():
        raise HTTPException(status_code=404, detail=f"note not found: {path}")
    return {
        "outgoing": archive.outgoing_links(_root(), path),
        "related": archive.related_notes(_root(), path),
    }


@app.get("/api/stats")
def get_stats() -> dict:
    """Archive-wide statistics for the Explore section (spec §10 Phase 4)."""
    return archive.stats(_root())


# --- Attachments (spec §4.1, §5.3) ----------------------------------------

MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024


@app.post("/api/attachments")
def upload_attachment(file: UploadFile = File(...)) -> dict:
    data = file.file.read()
    if not data:
        raise HTTPException(status_code=400, detail="attachment is empty")
    if len(data) > MAX_ATTACHMENT_BYTES:
        raise HTTPException(status_code=413, detail="attachment larger than 50 MB")
    try:
        return archive.save_attachment(_root(), file.filename or "attachment", data)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/attachment")
def get_attachment(path: str) -> FileResponse:
    try:
        attachment = archive.open_attachment(_root(), path)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    media_type = mimetypes.guess_type(attachment.name)[0] or "application/octet-stream"
    return FileResponse(attachment, media_type=media_type)


@app.get("/api/search")
def search(q: str) -> list[dict]:
    return archive.search_notes(_root(), q)


# Serve the built frontend when it exists (single-process local use).
if FRONTEND_DIST.exists():

    @app.get("/{full_path:path}", include_in_schema=False)
    def serve_frontend(full_path: str):
        if full_path.startswith("api/"):
            raise HTTPException(status_code=404, detail="Not found")
        candidate = (FRONTEND_DIST / full_path).resolve()
        try:
            candidate.relative_to(FRONTEND_DIST)
        except ValueError:
            raise HTTPException(status_code=400, detail="Bad request") from None
        if candidate.is_file():
            return FileResponse(candidate)
        return FileResponse(FRONTEND_DIST / "index.html")
