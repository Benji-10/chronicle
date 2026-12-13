import { useCallback, useEffect, useState } from "react";
import { NavLink, Route, Routes } from "react-router-dom";
import LoginGate from "./components/LoginGate";
import QuickCaptureModal from "./components/QuickCaptureModal";
import ArchivePage from "./pages/ArchivePage";
import Explore from "./pages/Explore";
import Journal from "./pages/Journal";
import NotePage from "./pages/NotePage";
import Search from "./pages/Search";
import { api, ApiError } from "./api";
import type { NoteInfo } from "./types";

type Theme = "light" | "dark";

/**
 * Phase 2 bootstrap state: the frontend probes /api/auth/session on load.
 * - "ok": no sign-in needed (auth off, or a valid session already exists)
 * - "required": the API demands a session → show the sign-in gate
 * - "offline": the API could not be reached at all
 */
type AuthState =
  | { status: "checking" }
  | { status: "ok" }
  | { status: "required" }
  | { status: "offline"; message: string };

export default function App() {
  const [notes, setNotes] = useState<NoteInfo[]>([]);
  const [theme, setTheme] = useState<Theme>(
    () => (localStorage.getItem("chronicle-theme") as Theme) || "light",
  );
  const [captureOpen, setCaptureOpen] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  const [auth, setAuth] = useState<AuthState>({ status: "checking" });

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("chronicle-theme", theme);
  }, [theme]);

  const refreshNotes = useCallback(() => {
    api
      .notes()
      .then(setNotes)
      .catch((err: ApiError | Error) => {
        if (err instanceof ApiError && err.kind === "auth") {
          setAuth({ status: "required" });
        } else {
          setNotes([]);
        }
      });
  }, []);

  // Probe the API before anything else; load notes only once usable.
  useEffect(() => {
    let cancelled = false;
    api
      .authSession()
      .then((session) => {
        if (cancelled) return;
        setAuth(
          session.auth_required && !session.authenticated
            ? { status: "required" }
            : { status: "ok" },
        );
      })
      .catch((err: ApiError | Error) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.kind === "auth") {
          setAuth({ status: "required" });
        } else {
          setAuth({
            status: "offline",
            message: err instanceof Error ? err.message : String(err),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (auth.status === "ok") refreshNotes();
  }, [auth, refreshNotes]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.altKey && (event.key === "q" || event.key === "Q")) {
        event.preventDefault();
        setCaptureOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const showFlash = useCallback((message: string) => {
    setFlash(message);
    window.setTimeout(() => setFlash(null), 2500);
  }, []);

  if (auth.status === "checking") {
    return (
      <div className="gate-wrap">
        <div className="pane muted">Connecting to the Chronicle API…</div>
      </div>
    );
  }

  if (auth.status === "offline") {
    return (
      <div className="gate-wrap">
        <div className="pane">
          <h2>Chronicle is offline</h2>
          <p className="error-text">{auth.message}</p>
          <p className="muted">
            The backend is not reachable from this build. Once it is deployed
            (see docs/DEPLOYMENT.md), set VITE_API_BASE_URL to the API origin
            and rebuild.
          </p>
        </div>
      </div>
    );
  }

  if (auth.status === "required") {
    return <LoginGate onAuthenticated={() => setAuth({ status: "ok" })} />;
  }

  return (
    <div className="app">
      <nav className="sidebar">
        <h1>Chronicle</h1>
        <NavLink to="/" end>
          Journal
        </NavLink>
        <NavLink to="/explore">Explore</NavLink>
        <NavLink to="/search">Search</NavLink>
        <NavLink to="/archive">Archive</NavLink>
        <button
          type="button"
          className="capture"
          onClick={() => setCaptureOpen(true)}
        >
          Quick capture <kbd>Alt+Q</kbd>
        </button>
        <button
          type="button"
          className="theme"
          onClick={() => setTheme(theme === "light" ? "dark" : "light")}
        >
          {theme === "light" ? "Dark theme" : "Light theme"}
        </button>
      </nav>
      <div className="main">
        <header className="mobilebar">
          <h1>Chronicle</h1>
          <button
            type="button"
            className="theme"
            onClick={() => setTheme(theme === "light" ? "dark" : "light")}
          >
            {theme === "light" ? "Dark" : "Light"}
          </button>
        </header>
        <div className="content">
          <Routes>
            <Route path="/" element={<Journal notes={notes} theme={theme} />} />
            <Route
              path="/explore"
              element={
                <Explore notes={notes} theme={theme} onNotesChanged={refreshNotes} />
              }
            />
            <Route path="/search" element={<Search />} />
            <Route path="/archive" element={<ArchivePage notes={notes} />} />
            <Route
              path="/note"
              element={<NotePage notes={notes} theme={theme} />}
            />
          </Routes>
        </div>
      </div>
      <nav className="bottomnav" aria-label="Primary">
        <NavLink to="/" end>
          Journal
        </NavLink>
        <NavLink to="/explore">Explore</NavLink>
        <button
          type="button"
          className="fab"
          aria-label="Quick capture"
          onClick={() => setCaptureOpen(true)}
        >
          +
        </button>
        <NavLink to="/search">Search</NavLink>
        <NavLink to="/archive">Archive</NavLink>
      </nav>
      {captureOpen && (
        <QuickCaptureModal
          notes={notes}
          onClose={() => setCaptureOpen(false)}
          onCaptured={(path) => {
            refreshNotes();
            showFlash(`Saved to ${path}`);
          }}
        />
      )}
      {flash && <div className="flash">{flash}</div>}
    </div>
  );
}
