import { useEffect, useRef, useState } from "react";
import Editor from "./Editor";
import { api } from "../api";
import type { Backlink, NoteDetail, NoteInfo } from "../types";

interface NoteViewProps {
  path: string;
  /** Optional loader, e.g. get-or-create for daily notes. */
  load?: () => Promise<NoteDetail>;
  notes: NoteInfo[];
  theme: "light" | "dark";
  onLoaded?: (detail: NoteDetail) => void;
  onBacklinks?: (backlinks: Backlink[]) => void;
}

/**
 * A single note: loads content, debounced autosave (spec §5.3),
 * word count and save indicator.
 */
export default function NoteView({
  path,
  load,
  notes,
  theme,
  onLoaded,
  onBacklinks,
}: NoteViewProps) {
  const [text, setText] = useState("");
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const loadedPath = useRef("");
  const latest = useRef("");
  const timer = useRef<number | undefined>(undefined);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    let cancelled = false;
    setError(null);
    setLoading(true);
    const fetchNote = loadRef.current
      ? loadRef.current()
      : api.note(path);
    fetchNote
      .then((detail) => {
        if (cancelled) return;
        setText(detail.content);
        latest.current = detail.content;
        loadedPath.current = path;
        setSavedAt(null);
        setLoading(false);
        onLoaded?.(detail);
        onBacklinks?.(detail.backlinks);
      })
      .catch((err: Error) => {
        if (cancelled) return;
        setError(err.message);
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  useEffect(() => {
    if (loading || loadedPath.current !== path) return;
    if (text === latest.current) return;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      api
        .saveNote(path, text)
        .then((result) => {
          latest.current = text;
          setSavedAt(result.updated);
          return api.backlinks(path);
        })
        .then(onBacklinks ?? (() => undefined))
        .catch((err: Error) => setError(err.message));
    }, 800);
    return () => window.clearTimeout(timer.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, loading, path]);

  const words = text.trim() ? text.trim().split(/\s+/).length : 0;

  if (loading) {
    return <div className="pane muted">Loading…</div>;
  }
  if (error && !text) {
    return <div className="pane error-text">{error}</div>;
  }
  return (
    <div className="note-view">
      <div className="note-head">
        <span className="note-path">{path}</span>
        <span className="note-status">
          {error ? (
            <span className="error-text">{error}</span>
          ) : savedAt ? (
            `Saved at ${savedAt.slice(11, 16)}`
          ) : (
            "Autosave on"
          )}
        </span>
      </div>
      <div className="editor-shell">
        <Editor value={text} notes={notes} theme={theme} onChange={setText} />
      </div>
      <div className="note-foot muted">
        {words} {words === 1 ? "word" : "words"} · changes save automatically
      </div>
    </div>
  );
}
