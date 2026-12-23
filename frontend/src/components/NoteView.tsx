import { useEffect, useRef, useState } from "react";
import { ApiError, api } from "../api";
import Editor, { type EditorHandle } from "./Editor";
import { formatCreated, joinNoteHeader, splitNoteHeader } from "../noteContent";
import type { Backlink, NoteDetail, NoteInfo } from "../types";

interface NoteViewProps {
  path: string;
  /** Optional loader, e.g. get-or-create for daily notes. */
  load?: () => Promise<NoteDetail>;
  notes: NoteInfo[];
  theme: "light" | "dark";
  onLoaded?: (detail: NoteDetail) => void;
  onBacklinks?: (backlinks: Backlink[]) => void;
  /** Daily notes are identified by their path; renaming them is disabled. */
  allowRename?: boolean;
  /** Called with the new path after a successful rename. */
  onRenamed?: (newPath: string, notesWithUpdatedLinks: number) => void;
  /** Refresh the note index (after creating a missing destination note). */
  onNotesChanged?: () => void;
  /** Open another note (Ctrl/Cmd+click on a wikilink in the editor). */
  onNavigate?: (path: string) => void;
}

/**
 * A single note: loads content, debounced autosave (spec §5.3), word count
 * and save indicator.
 *
 * Phase 4 additions: concurrent-edit conflicts are detected via the
 * ``updated`` timestamp and surfaced as a choice instead of silently
 * overwriting (spec §5.6); the toolbar offers rename (spec §4.5) and
 * attachment insertion (spec §5.3); wikilink autocomplete can create missing
 * destination notes.
 *
 * The note's header block — frontmatter, plus the daily template's date
 * heading — is metadata, not prose: the editor shows and edits only the
 * body, and saves re-attach the header byte-for-byte (noteContent.ts), so
 * titles, `updated:` patching and heading links keep working unchanged.
 */
export default function NoteView({
  path,
  load,
  notes,
  theme,
  onLoaded,
  onBacklinks,
  allowRename = true,
  onRenamed,
  onNotesChanged,
  onNavigate,
}: NoteViewProps) {
  const [text, setText] = useState("");
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [attaching, setAttaching] = useState(false);
  const [created, setCreated] = useState<string | null>(null);
  const loadedPath = useRef("");
  const latest = useRef("");
  /** Hidden metadata prefix (frontmatter + template date heading). */
  const header = useRef("");
  const expectedUpdated = useRef<string | undefined>(undefined);
  const timer = useRef<number | undefined>(undefined);
  const loadRef = useRef(load);
  loadRef.current = load;
  const editorRef = useRef<EditorHandle | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const applyDetail = (detail: NoteDetail) => {
    const { header: hidden, body } = splitNoteHeader(detail.content, path);
    header.current = hidden;
    setText(body);
    latest.current = body;
    expectedUpdated.current =
      detail.meta.updated === undefined || detail.meta.updated === null
        ? undefined
        : String(detail.meta.updated);
    setCreated(formatCreated(detail.meta.created));
    loadedPath.current = path;
    setSavedAt(null);
    setConflict(null);
    setError(null);
    setLoading(false);
    onLoaded?.(detail);
    onBacklinks?.(detail.backlinks);
  };

  const reload = () => {
    const fetchNote = loadRef.current ? loadRef.current() : api.note(path);
    fetchNote.then(applyDetail).catch((err: Error) => setError(err.message));
  };

  useEffect(() => {
    let cancelled = false;
    setError(null);
    setConflict(null);
    setLoading(true);
    const fetchNote = loadRef.current ? loadRef.current() : api.note(path);
    fetchNote
      .then((detail) => {
        if (cancelled) return;
        applyDetail(detail);
      })
      .catch((err: ApiError | Error) => {
        if (cancelled) return;
        setError(
          err instanceof ApiError && err.kind === "network"
            ? "You are offline — this note cannot load until you are back online."
            : err.message,
        );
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
        .saveNote(path, joinNoteHeader(header.current, text), expectedUpdated.current)
        .then((result) => {
          latest.current = text;
          expectedUpdated.current = result.updated;
          setSavedAt(result.updated);
          setConflict(null);
          return api.backlinks(path);
        })
        .then(onBacklinks ?? (() => undefined))
        .catch((err: ApiError | Error) => {
          if (err instanceof ApiError && err.status === 409) {
            // Changed elsewhere while editing: surface, never overwrite (§5.6).
            setConflict(
              "This note was changed on another device while you were editing.",
            );
            setSavedAt(null);
          } else if (err instanceof ApiError && err.kind === "network") {
            setError("Offline — your changes are not saved yet. Reconnecting…");
          } else {
            setError(err.message);
          }
        });
    }, 800);
    return () => window.clearTimeout(timer.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, loading, path]);

  /** Keep my edits: explicit overwrite after a conflict was surfaced. */
  const keepLocalVersion = () => {
    api
      .saveNote(path, joinNoteHeader(header.current, text))
      .then((result) => {
        latest.current = text;
        expectedUpdated.current = result.updated;
        setSavedAt(result.updated);
        setConflict(null);
        setError(null);
        return api.backlinks(path);
      })
      .then(onBacklinks ?? (() => undefined))
      .catch((err: Error) => setError(err.message));
  };

  const rename = async () => {
    const newPath = window.prompt(
      "New note path, relative to the archive",
      path,
    );
    if (!newPath || newPath.trim() === path) return;
    try {
      const result = await api.renameNote(path, newPath.trim());
      onRenamed?.(result.path, result.notesWithUpdatedLinks);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  /**
   * Create a missing destination note offered by wikilink autocomplete
   * (spec §4.5). Bare names go to Inbox/, the natural collection point.
   */
  const createMissingNote = async (target: string): Promise<string | null> => {
    const clean = target.replace(/\.md$/, "").trim();
    if (!clean) return null;
    const notePath = clean.includes("/") ? `${clean}.md` : `Inbox/${clean}.md`;
    try {
      await api.createNote(notePath);
      onNotesChanged?.();
      return notePath.replace(/\.md$/, "");
    } catch {
      return null; // already exists or offline — link as typed
    }
  };

  const attach = async (file: File) => {
    setAttaching(true);
    setStatus(null);
    try {
      const uploaded = await api.uploadAttachment(file);
      const link = uploaded.path.replace(/\.md$/, "");
      editorRef.current?.insert(
        uploaded.kind === "image" ? `![[${link}]]` : `[[${link}]]`,
      );
      setStatus(`Attached ${uploaded.path}`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setAttaching(false);
    }
  };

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
        <span className="note-actions">
          {allowRename && (
            <button type="button" className="linkbtn" onClick={() => void rename()}>
              Rename
            </button>
          )}
          <button
            type="button"
            className="linkbtn"
            disabled={attaching}
            onClick={() => fileRef.current?.click()}
          >
            {attaching ? "Attaching…" : "Attach"}
          </button>
          <input
            ref={fileRef}
            type="file"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) void attach(file);
            }}
          />
          <span className="note-status">
            {error ? (
              <span className="error-text">{error}</span>
            ) : savedAt ? (
              `Saved at ${savedAt.slice(11, 16)}`
            ) : (
              "Autosave on"
            )}
          </span>
        </span>
      </div>
      {conflict && (
        <div className="conflict-bar" role="alert">
          <span>{conflict}</span>
          <span className="row-inline">
            <button type="button" onClick={reload}>
              Reload server version
            </button>
            <button type="button" className="primary" onClick={keepLocalVersion}>
              Keep my edits
            </button>
          </span>
        </div>
      )}
      <div className="editor-shell">
        <Editor
          ref={editorRef}
          value={text}
          notes={notes}
          theme={theme}
          currentPath={path}
          onChange={setText}
          onOpenLink={
            onNavigate ? (target) => onNavigate(target) : undefined
          }
          onCreateNote={
            onNotesChanged ? (target) => createMissingNote(target) : undefined
          }
        />
      </div>
      <div className="note-foot muted">
        {status ? (
          <span>{status}</span>
        ) : (
          <span>
            {words} {words === 1 ? "word" : "words"}
            {created ? ` · created ${created}` : ""} · changes save
            automatically
          </span>
        )}
      </div>
    </div>
  );
}
