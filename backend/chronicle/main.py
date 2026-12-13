"""Chronicle backend: a FastAPI service over the Markdown archive.

Development: run with
    uvicorn chronicle.main:app --reload --app-dir backend

Single-process mode: build the frontend (npm run build) and the backend
serves it from frontend/dist at http://localhost:8000.

Deployment (Phase 2, spec v1.1 §3.3): run behind a reverse proxy with TLS,
with the deployed frontend's origin allow-listed via CHRONICLE_CORS_ORIGINS.
The frontend reaches this API exclusively over HTTPS with a configurable
base URL (frontend VITE_API_BASE_URL).
"""
from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import date
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel

from . import archive
from .config import DEFAULT_FOLDERS, archive_root, cors_origins, load_settings

FRONTEND_DIST = Path(__file__).resolve().parents[2] / "frontend" / "dist"


@asynccontextmanager
async def lifespan(_app: FastAPI):
    archive.init_archive(archive_root())
    yield


app = FastAPI(title="Chronicle", version="0.1.0", lifespan=lifespan)

# Explicit origin allow-list (never "*") because the API uses credentials;
# see config.cors_origins. Authentication itself arrives in Phase 2.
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
    return {
        "status": "ok",
        "app": "Chronicle",
        "version": "0.1.0",
        "archive_root": str(_root()),
    }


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


@app.put("/api/note")
def save_note(body: SaveNoteBody) -> dict:
    try:
        return archive.write_note(_root(), body.path, body.content)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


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


@app.post("/api/quick-capture")
def quick_capture(body: QuickCaptureBody) -> dict:
    try:
        return archive.quick_capture(_root(), body.text, body.destination)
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
