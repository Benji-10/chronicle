import { useState } from "react";
import type { FormEvent } from "react";
import { api, ApiError } from "../api";

/**
 * Phase 2 sign-in gate: shown when the API reports that a session is
 * required (spec §8: authenticated access in production). Signing in
 * issues the session cookie used by every later request. A link to the
 * connection screen offers a way back when the wrong origin is connected.
 */
export default function LoginGate({
  onAuthenticated,
  onConnection,
}: {
  onAuthenticated: () => void;
  /** Opens the API connection screen (e.g. to pick a different origin). */
  onConnection?: () => void;
}) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !password) return;
    setBusy(true);
    setError(null);
    try {
      await api.authLogin(password);
      onAuthenticated();
    } catch (err) {
      if (err instanceof ApiError && err.kind === "auth") {
        setError("Incorrect password.");
      } else if (err instanceof ApiError && err.kind === "network") {
        setError("Cannot reach the Chronicle API. Check that the backend is running.");
      } else {
        setError(err instanceof Error ? err.message : "Sign-in failed.");
      }
      setBusy(false);
    }
  };

  return (
    <div className="auth-gate">
      <form className="auth-card pane" onSubmit={submit}>
        <h2>Chronicle</h2>
        <p className="muted">Sign in to your archive.</p>
        <input
          type="password"
          name="password"
          placeholder="Password"
          autoComplete="current-password"
          autoFocus
          value={password}
          disabled={busy}
          onChange={(event) => setPassword(event.target.value)}
        />
        {error && <p className="error-text">{error}</p>}
        <div className="row">
          <button type="submit" className="primary" disabled={busy || !password}>
            {busy ? "Signing in…" : "Sign in"}
          </button>
        </div>
        {onConnection && (
          <button type="button" className="linklike" onClick={onConnection}>
            Use a different API origin
          </button>
        )}
      </form>
    </div>
  );
}
