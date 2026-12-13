import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { NoteInfo } from "../types";

interface QuickCaptureModalProps {
  notes: NoteInfo[];
  onClose: () => void;
  onCaptured: (path: string) => void;
}

/**
 * Global quick entry (spec §5.4): a short observation is appended,
 * timestamped, to today's note by default or to a chosen destination.
 * Open with Alt+Q, the sidebar button or the mobile FAB — one tap away.
 */
export default function QuickCaptureModal({
  notes,
  onClose,
  onCaptured,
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
