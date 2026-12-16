import { useState } from "react";
import type { FormEvent } from "react";
import {
  ApiError,
  apiBase,
  apiBaseSource,
  clearApiBase,
  probeOrigin,
  setApiBase,
} from "../api";

/**
 * Runtime API connection (spec v1.1 §3.2 — the configurable base URL).
 *
 * Before the cloud VM exists (Phase 2), the deployed frontend has no backend
 * at its own origin. Instead of dead-ending, this screen lets the user point
 * the app at any reachable Chronicle backend — e.g. the single-process server
 * on their own machine exposed over an HTTPS tunnel — without a rebuild. The
 * choice is stored per-device (localStorage) and the app re-probes on save.
 *
 * Two modes:
 *  - "gate":     no API answered at all — connect, or continue in capture-only
 *                offline mode (quick captures queue locally, spec §5.6)
 *  - "settings": opened from the app shell to inspect/change the origin
 */
export default function ApiConnection({
  mode,
  onContinueOffline,
  onClose,
  detail,
}: {
  mode: "gate" | "settings";
  /** Gate mode only: enter capture-only offline mode. */
  onContinueOffline?: () => void;
  /** Settings mode only: close the overlay (the app re-probes on save). */
  onClose?: () => void;
  /** Gate mode: the underlying probe failure message. */
  detail?: string;
}) {
  const [value, setValue] = useState("");
  const [testing, setTesting] = useState(false);
  const [status, setStatus] = useState<
    { kind: "ok"; version: string } | { kind: "error"; message: string } | null
  >(null);

  const current = apiBase();
  const source = apiBaseSource();
  const sourceLabel =
    source === "user"
      ? "chosen on this device"
      : source === "build"
        ? "set at build time (VITE_API_BASE_URL)"
        : "same origin as this page (development or single-process mode)";

  // A page served over HTTPS cannot call a plain-HTTP API (mixed content),
  // except localhost — worth naming explicitly because "it works when I test
  // it in the terminal" is exactly the trap.
  const candidate = value.trim().replace(/\/+$/, "");
  const mixedContent =
    window.location.protocol === "https:" &&
    /^http:\/\//i.test(candidate) &&
    !/\/\/(localhost|127\.0\.0\.1)([:\/]|$)/i.test(candidate);

  const test = async () => {
    if (!candidate || testing) return;
    setTesting(true);
    setStatus(null);
    try {
      const health = await probeOrigin(candidate);
      setStatus({ kind: "ok", version: health.version });
    } catch (err) {
      setStatus({
        kind: "error",
        message: err instanceof ApiError ? err.message : String(err),
      });
    } finally {
      setTesting(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!candidate || mixedContent) return;
    try {
      setApiBase(candidate);
    } catch (err) {
      setStatus({
        kind: "error",
        message: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    // The app root listens for the change event and re-probes the session
    // against the new origin; on success the gate disappears on its own.
    if (mode === "settings") onClose?.();
    setStatus(null);
  };

  return (
    <div
      className={mode === "gate" ? "gate-wrap" : "modal-backdrop"}
      onClick={mode === "settings" ? onClose : undefined}
    >
      <form
        className={mode === "gate" ? "pane auth-card" : "modal connection-modal"}
        onSubmit={submit}
        onClick={
          mode === "settings"
            ? (event) => event.stopPropagation()
            : undefined
        }
      >
        <h2>{mode === "gate" ? "No Chronicle API connected" : "API connection"}</h2>

        {mode === "gate" ? (
          <>
            <p className="muted">
              This frontend has no Chronicle backend at its own address. Run
              the backend (see the README, “Using Chronicle before the cloud
              VM”) and enter its origin below — or continue offline and use
              quick capture, which queues in this browser and syncs once a
              backend is connected.
            </p>
            {detail && <p className="error-text">{detail}</p>}
          </>
        ) : (
          <p className="muted">
            The API origin is{" "}
            <strong>{current === "" ? "this page's own origin" : current}</strong>{" "}
            ({sourceLabel}).
          </p>
        )}

        {mode === "settings" && source === "user" && (
          <button
            type="button"
            className="linklike"
            onClick={() => {
              clearApiBase();
              setValue("");
              setStatus(null);
            }}
          >
            Reset to the build-time default
          </button>
        )}

        <label className="connection-label" htmlFor="api-origin">
          Chronicle API origin
        </label>
        <div className="row connection-row">
          <input
            id="api-origin"
            name="api-origin"
            type="url"
            inputMode="url"
            autoComplete="url"
            spellCheck={false}
            placeholder="https://your-backend.example.com"
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
              setStatus(null);
            }}
          />
          <button
            type="button"
            disabled={!candidate || testing}
            onClick={() => void test()}
          >
            {testing ? "Testing…" : "Test"}
          </button>
        </div>

        {mixedContent && (
          <p className="error-text">
            This page is served over HTTPS, so the browser will block calls to
            a plain-http origin. Use an https:// address (e.g. via a tunnel) or
            http://localhost.
          </p>
        )}

        {status?.kind === "ok" && (
          <p className="ok-text">
            Chronicle API v{status.version} answered at {candidate}.
          </p>
        )}
        {status?.kind === "error" && (
          <p className="error-text">{status.message}</p>
        )}

        <div className="row connection-actions">
          {mode === "settings" && (
            <button type="button" onClick={onClose}>
              Close
            </button>
          )}
          {mode === "gate" && (
            <button
              type="button"
              onClick={() => {
                onContinueOffline?.();
              }}
            >
              Continue offline
            </button>
          )}
          <button
            type="submit"
            className="primary"
            disabled={!candidate || mixedContent}
          >
            Save &amp; connect
          </button>
        </div>
      </form>
    </div>
  );
}
