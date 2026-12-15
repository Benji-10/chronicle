import { useEffect, useState } from "react";

const DISMISS_KEY = "chronicle-install-dismissed";

/** Minimal shape of the non-standard beforeinstallprompt event. */
interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

function isStandalone(): boolean {
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    // iOS Safari
    (navigator as unknown as { standalone?: boolean }).standalone === true
  );
}

function isIOS(): boolean {
  return /iphone|ipad|ipod/i.test(navigator.userAgent);
}

/**
 * PWA install prompt (spec §10 Phase 4): the standard event where the browser
 * offers one (Chrome/Android/Edge), a one-time hint on iOS Safari where no
 * event exists, and nothing once installed or dismissed.
 */
export default function InstallPrompt() {
  const [deferred, setDeferred] = useState<InstallPromptEvent | null>(null);
  const [hidden, setHidden] = useState(
    () => localStorage.getItem(DISMISS_KEY) === "1" || isStandalone(),
  );

  useEffect(() => {
    const onPrompt = (event: Event) => {
      event.preventDefault();
      setDeferred(event as InstallPromptEvent);
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    return () => window.removeEventListener("beforeinstallprompt", onPrompt);
  }, []);

  if (hidden || isStandalone()) return null;

  const dismiss = () => {
    localStorage.setItem(DISMISS_KEY, "1");
    setHidden(true);
  };

  const install = async () => {
    if (!deferred) return;
    await deferred.prompt();
    await deferred.userChoice;
    setDeferred(null);
  };

  return (
    <div className="install-prompt" role="note">
      <div>
        <strong>Install Chronicle</strong>
        {deferred ? (
          <p className="muted">
            Add it to your home screen for a full-screen, offline-capable app.
          </p>
        ) : isIOS() ? (
          <p className="muted">
            In Safari, tap Share, then “Add to Home Screen” to install the app.
          </p>
        ) : (
          <p className="muted">
            Install from your browser menu (“Install app” / “Add to Home
            Screen”) for offline access.
          </p>
        )}
      </div>
      {deferred && (
        <button type="button" className="primary" onClick={() => void install()}>
          Install
        </button>
      )}
      <button
        type="button"
        className="linkbtn"
        aria-label="Dismiss"
        onClick={dismiss}
      >
        ✕
      </button>
    </div>
  );
}
