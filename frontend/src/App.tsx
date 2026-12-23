import { useCallback, useEffect, useState } from "react";
import { NavLink, Route, Routes } from "react-router-dom";
import ApiConnection from "./components/ApiConnection";
import LoginGate from "./components/LoginGate";
import InstallPrompt from "./components/InstallPrompt";
import QuickCaptureModal from "./components/QuickCaptureModal";
import ArchivePage from "./pages/ArchivePage";
import Explore from "./pages/Explore";
import GraphPage from "./pages/GraphPage";
import Journal from "./pages/Journal";
import NotePage from "./pages/NotePage";
import Photos from "./pages/Photos";
import Search from "./pages/Search";
import { api, ApiError, onApiBaseChange } from "./api";
import {
  drainQueue,
  queuedCount,
  queuedItems,
  removeQueued,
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
 *   /api path) → connection screen: point this build at a reachable backend
 *   (e.g. the single-process server on the user's machine) or continue in
 *   capture-only offline mode — not the hard gate it was before the VM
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
  // Connection screen: overlay opened from the app shell / sign-in gate.
  const [connectionOpen, setConnectionOpen] = useState(false);
  // Capture-only mode, chosen on the connection gate before any backend
  // exists: the app stays usable for quick captures (spec §5.6).
  const [offlineChoice, setOfflineChoice] = useState(false);
  const [queueOpen, setQueueOpen] = useState(false);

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

  // When the API origin changes (connection screen), re-probe from scratch:
  // leave capture-only offline mode and check the new origin's session.
  useEffect(
    () =>
      onApiBaseChange(() => {
        setOfflineChoice(false);
        setConnectionOpen(false);
        setAuth({ status: "checking" });
        probeSession();
      }),
    [probeSession],
  );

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

  if (auth.status === "misconfigured" && !offlineChoice) {
    // Before the VM exists, this is the entry point of the deployed build:
    // no API answered at this origin. Connect to a reachable backend, or
    // continue in capture-only offline mode — not a dead end.
    return (
      <ApiConnection
        mode="gate"
        detail={auth.message}
        onContinueOffline={() => setOfflineChoice(true)}
      />
    );
  }

  if (auth.status === "required") {
    return (
      <>
        <LoginGate
          onAuthenticated={() => setAuth({ status: "ok" })}
          onConnection={() => setConnectionOpen(true)}
        />
        {connectionOpen && (
          <ApiConnection
            mode="settings"
            onClose={() => setConnectionOpen(false)}
          />
        )}
      </>
    );
  }

  const offlineNow =
    auth.status === "offline" ||
    (auth.status === "misconfigured" && offlineChoice) ||
    !online;

  return (
    <div className="app">
      <nav className="sidebar">
        <h1>Chronicle</h1>
        <NavLink to="/" end>
          Journal
        </NavLink>
        <NavLink to="/explore">Explore</NavLink>
        <NavLink to="/graph">Graph</NavLink>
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
        <button
          type="button"
          className="connection"
          onClick={() => setConnectionOpen(true)}
        >
          API connection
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
            automatically.{" "}
            <button
              type="button"
              className="linklike"
              onClick={() => setConnectionOpen(true)}
            >
              Connect to a backend…
            </button>
          </div>
        )}
        {offlineNow && queueCount > 0 && (
          <div className="banner banner-actions" role="status">
            <button
              type="button"
              className="linklike"
              onClick={() => setQueueOpen(!queueOpen)}
            >
              {queueOpen ? "Hide" : "View"} queued captures ({queueCount})
            </button>
          </div>
        )}
        {offlineNow && queueOpen && queueCount > 0 && (
          <div className="queue-list pane">
            {queuedItems().map((item) => (
              <div className="queue-item" key={item.id}>
                <div className="queue-meta muted">
                  {item.clientDate} {item.clientTime} →{" "}
                  {item.destination || "today's daily note"}
                </div>
                <p className="queue-text">{item.text}</p>
                <button
                  type="button"
                  className="linklike"
                  onClick={() => removeQueued(item.id)}
                >
                  Delete
                </button>
              </div>
            ))}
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
            <Route path="/graph" element={<GraphPage theme={theme} />} />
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
        <NavLink to="/graph">Graph</NavLink>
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
      {connectionOpen && (
        <ApiConnection mode="settings" onClose={() => setConnectionOpen(false)} />
      )}
    </div>
  );
}
