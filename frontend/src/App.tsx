import { useCallback, useEffect, useState } from "react";
import { NavLink, Route, Routes } from "react-router-dom";
import LoginGate from "./components/LoginGate";
import InstallPrompt from "./components/InstallPrompt";
import QuickCaptureModal from "./components/QuickCaptureModal";
import ArchivePage from "./pages/ArchivePage";
import Explore from "./pages/Explore";
import Journal from "./pages/Journal";
import NotePage from "./pages/NotePage";
import Photos from "./pages/Photos";
import Search from "./pages/Search";
import { api, ApiError } from "./api";
import {
  drainQueue,
  queuedCount,
  subscribe as subscribeQueue,
} from "./captureQueue";
import type { NoteInfo } from "./types";

type Theme = "light" | "dark";

/**
 * Phase 2 bootstrap state: the frontend probes /api/auth/session on load.
 * - "ok": no sign-in needed (auth off, or a valid session already exists)
 * - "required": the API demands a session → show the sign-in gate
 * - "offline": the API could not be reached → soft mode: the app stays
 *   usable, quick captures are queued locally and synced later (spec §5.6)
 * - "misconfigured": the origin answered, but not with the API (HTML for an
 *   /api path) → hard gate; this build points at no backend
 */
type AuthState =
  | { status: "checking" }
  | { status: "ok" }
  | { status: "offline" }
  | { status: "misconfigured"; message: string }
  | { status: "required" };

export default function App() {
  const [notes, setNotes] = useState<NoteInfo[]>([]);
  const [theme, setTheme] = useState<Theme>(
    () => (localStorage.getItem("chronicle-theme") as Theme) || "light",
  );
  const [captureOpen, setCaptureOpen] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  const [auth, setAuth] = useState<AuthState>({ status: "checking" });
  const [online, setOnline] = useState(() => navigator.onLine);
  const [queueCount, setQueueCount] = useState(() => queuedCount());

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("chronicle-theme", theme);
  }, [theme]);

  useEffect(() => subscribeQueue(setQueueCount), []);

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

  const probeSession = useCallback(() => {
    api
      .authSession()
      .then((session) => {
        setAuth(
          session.auth_required && !session.authenticated
            ? { status: "required" }
            : { status: "ok" },
        );
      })
      .catch((err: ApiError | Error) => {
        if (err instanceof ApiError && err.kind === "auth") {
          setAuth({ status: "required" });
        } else if (err instanceof ApiError && err.kind === "protocol") {
          setAuth({
            status: "misconfigured",
            message: err.message,
          });
        } else {
          // Network unreachable: soft offline mode (spec §5.6) — the app
          // stays usable; quick captures queue locally and sync later.
          setAuth({ status: "offline" });
        }
      });
  }, []);

  useEffect(() => {
    probeSession();
  }, [probeSession]);

  useEffect(() => {
    if (auth.status === "ok") refreshNotes();
  }, [auth, refreshNotes]);

  const showFlash = useCallback((message: string) => {
    setFlash(message);
    window.setTimeout(() => setFlash(null), 2500);
  }, []);

  /** Replay queued offline captures (spec §5.6), then refresh the index. */
  const syncQueue = useCallback(async () => {
    if (queueCount === 0) return;
    const result = await drainQueue();
    if (result.synced > 0) {
      refreshNotes();
      showFlash(
        `Synced ${result.synced} offline ${
          result.synced === 1 ? "capture" : "captures"
        }`,
      );
    } else if (result.dropped > 0) {
      refreshNotes();
      showFlash(`${result.dropped} queued capture(s) could not be saved`);
    }
  }, [queueCount, refreshNotes, showFlash]);

  // Drain on becoming usable, and whenever the queue grows while online
  // (e.g. captures queued in another tab of this device).
  useEffect(() => {
    if (auth.status === "ok" && online && queueCount > 0) void syncQueue();
  }, [auth.status, online, queueCount, syncQueue]);

  useEffect(() => {
    const goOnline = () => {
      setOnline(true);
      probeSession();
    };
    const goOffline = () => setOnline(false);
    window.addEventListener("online", goOnline);
    window.addEventListener("offline", goOffline);
    return () => {
      window.removeEventListener("online", goOnline);
      window.removeEventListener("offline", goOffline);
    };
  }, [probeSession]);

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

  if (auth.status === "checking") {
    return (
      <div className="gate-wrap">
        <div className="pane muted">Connecting to the Chronicle API…</div>
      </div>
    );
  }

  if (auth.status === "misconfigured") {
    return (
      <div className="gate-wrap">
        <div className="pane">
          <h2>No Chronicle API at this address</h2>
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

  const offlineNow = auth.status === "offline" || !online;

  return (
    <div className="app">
      <nav className="sidebar">
        <h1>Chronicle</h1>
        <NavLink to="/" end>
          Journal
        </NavLink>
        <NavLink to="/explore">Explore</NavLink>
        <NavLink to="/photos">Photos</NavLink>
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
        {offlineNow && (
          <div className="banner" role="status">
            Offline — notes cannot be edited right now, but quick captures are
            queued{queueCount > 0 ? ` (${queueCount})` : ""} and sync
            automatically.
          </div>
        )}
        {!offlineNow && queueCount > 0 && (
          <div className="banner" role="status">
            {queueCount} offline {queueCount === 1 ? "capture" : "captures"}{" "}
            waiting to sync…
          </div>
        )}
        <div className="content">
          <Routes>
            <Route
              path="/"
              element={
                <Journal notes={notes} theme={theme} onNotesChanged={refreshNotes} />
              }
            />
            <Route
              path="/explore"
              element={
                <Explore notes={notes} theme={theme} onNotesChanged={refreshNotes} />
              }
            />
            <Route path="/search" element={<Search />} />
            <Route path="/photos" element={<Photos />} />
            <Route
              path="/archive"
              element={<ArchivePage notes={notes} onNotesChanged={refreshNotes} />}
            />
            <Route
              path="/note"
              element={
                <NotePage notes={notes} theme={theme} onNotesChanged={refreshNotes} />
              }
            />
          </Routes>
        </div>
      </div>
      <nav className="bottomnav" aria-label="Primary">
        <NavLink to="/" end>
          Journal
        </NavLink>
        <NavLink to="/explore">Explore</NavLink>
        <NavLink to="/photos">Photos</NavLink>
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
          onQueued={(count) => {
            showFlash(
              `Offline — queued (${count}). It will sync automatically.`,
            );
          }}
        />
      )}
      <InstallPrompt />
      {flash && <div className="flash">{flash}</div>}
    </div>
  );
}
