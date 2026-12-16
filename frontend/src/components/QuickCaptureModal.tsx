import { useEffect, useRef, useState } from "react";
import { ApiError, api } from "../api";
import { enqueue, localDateIso, localTimeHHMM, queuedCount } from "../captureQueue";
import type { NoteInfo } from "../types";

interface QuickCaptureModalProps {
  notes: NoteInfo[];
  onClose: () => void;
  onCaptured: (path: string) => void;
  /** Called when the backend is unreachable and the entry was queued (spec §5.6). */
  onQueued?: (count: number) => void;
}

/**
 * Global quick entry (spec §5.4): a short observation is appended,
 * timestamped, to today's note by default or to a chosen destination.
 * Open with Alt+Q or the sidebar button.
 *
 * Offline (spec §5.6): if the API cannot be reached, the entry is queued
 * locally with the device's date and time and synchronises automatically.
 */
export default function QuickCaptureModal({
  notes,
  onClose,
  onCaptured,
  onQueued,
}: QuickCaptureModalProps) {
  const [text, setText] = useState("");
  const [destination, setDestination] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const submit = async () => {
    if (!text.trim() || saving) return;
    setSaving(true);
    try {
      const result = await api.quickCapture(text, destination || undefined);
      onCaptured(result.path);
      onClose();
    } catch (err) {
      // No API reachable (offline, or an origin that is not the backend —
      // e.g. the deployed frontend before any API is connected): queue
      // locally with the device's date and time and sync later (spec §5.6).
      if (
        err instanceof ApiError &&
        (err.kind === "network" || err.kind === "protocol")
      ) {
        enqueue({
          text: text.trim(),
          destination,
          clientDate: localDateIso(),
          clientTime: localTimeHHMM(),
        });
        onQueued?.(queuedCount());
        onClose();
        return;
      }
      setStatus((err as Error).message);
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(event) => event.stopPropagation()}>
        <h3>Quick capture</h3>
        <textarea
          ref={inputRef}
          rows={4}
          value={text}
          placeholder="A thought, event or observation…"
          enterKeyHint="done"
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
              void submit();
            }
          }}
        />
        <div className="row">
          <select
            value={destination}
            onChange={(event) => setDestination(event.target.value)}
            title="Destination note"
          >
            <option value="">Today's daily note</option>
            {notes
              .filter((note) => note.type !== "daily")
              .map((note) => (
                <option key={note.path} value={note.path}>
                  {note.path}
                </option>
              ))}
          </select>
          <button
            type="button"
            className="primary"
            disabled={saving || !text.trim()}
            onClick={() => void submit()}
          >
            {saving ? "Saving…" : "Capture"}
          </button>
        </div>
        {status && <p className="error-text">{status}</p>}
      </div>
    </div>
  );
}
