import { useEffect, useRef, useState } from "react";
import { ApiError, api } from "../api";
import Editor, { type EditorHandle } from "./Editor";
import { renderMarkdown } from "../markdown";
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
  /** Called after this note was deleted (the parent navigates away). */
  onDeleted?: () => void;
}

/** What the Retouch flow keeps so it can be applied, or undone. */
interface RetouchUndo {
  /** The text before the rewrite was applied. */
  before: string;
  /** The applied rewrite — any later manual edit retires the undo. */
  after: string;
}

function countWords(text: string): number {
  return text.trim() ? text.trim().split(/\s+/).length : 0;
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
 *
 * AI retouch: the toolbar can send the visible body to the backend, which
 * rewrites it through an OpenAI-compatible provider. The rewrite is never
 * applied sight-unseen — it opens in a review panel (rendered markdown,
 * word delta, Apply/Cancel), and applying keeps an undo for as long as the
 * text is untouched afterwards. The hidden header is never sent, so
 * frontmatter and the daily date heading survive rewrites byte-for-byte.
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
  onDeleted,
}: NoteViewProps) {
  const [text, setText] = useState("");
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [attaching, setAttaching] = useState(false);
  const [created, setCreated] = useState<string | null>(null);
  /** Whether the backend has an AI provider configured (Retouch button). */
  const [aiEnabled, setAiEnabled] = useState(false);
  /** A rewrite awaiting review; the editor is covered while set. */
  const [proposed, setProposed] = useState<string | null>(null);
  const [retouching, setRetouching] = useState(false);
  const [retouchUndo, setRetouchUndo] = useState<RetouchUndo | null>(null);
  const loadedPath = useRef("");
  const latest = useRef("");
  /** Hidden metadata prefix (frontmatter + template date heading). */
  const header = useRef("");
  /** The body the last retouch was generated from (undo target). */
  const retouchBefore = useRef("");
  /** Bumped whenever fresh server content lands (load/reload), so an
   * in-flight retouch of superseded text is discarded instead of applied. */
  const retouchSeq = useRef(0);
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
    // Fresh server content supersedes any rewrite being reviewed or
    // requested — applying it would silently replace the loaded text.
    setProposed(null);
    setRetouchUndo(null);
    retouchSeq.current += 1;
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
    // Switching notes discards any pending rewrite and its undo — they
    // belong to the previous note's body.
    setProposed(null);
    setRetouchUndo(null);
    // Probe the AI provider once per mount: the Retouch button only appears
    // when the backend reports one is configured. Failure (e.g. offline)
    // just leaves the feature hidden — nothing to surface for a hidden button.
    api
      .aiStatus()
      .then((info) => {
        if (!cancelled) setAiEnabled(info.enabled);
      })
      .catch(() => undefined);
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

  /**
   * Send the visible body for an AI rewrite. The hidden header never
   * leaves the browser; only `text` (what the editor shows) is rewritten,
   * and nothing changes until the proposal is applied.
   */
  const startRetouch = () => {
    if (!text.trim() || retouching) return;
    retouchBefore.current = text;
    const seq = retouchSeq.current;
    setRetouching(true);
    setStatus(null);
    setError(null);
    api
      .retouch(text)
      .then((result) => {
        if (!result.text.trim()) {
          throw new Error("The rewrite came back empty — nothing was changed.");
        }
        if (seq !== retouchSeq.current) {
          // The note reloaded (or switched) while the provider was thinking:
          // the rewrite is of text that is no longer in the editor.
          setStatus("The note changed while retouching — nothing was applied.");
          return;
        }
        setProposed(result.text);
      })
      .catch((err: ApiError | Error) => setError(err.message))
      .finally(() => setRetouching(false));
  };

  const applyRetouch = () => {
    if (proposed === null) return;
    setRetouchUndo({ before: retouchBefore.current, after: proposed });
    setText(proposed);
    setProposed(null);
    // Autosave picks the new text up (text !== latest); the undo offer in
    // the footer is retired by the first manual edit (handleEditorChange).
  };

  const undoRetouch = () => {
    if (!retouchUndo) return;
    setText(retouchUndo.before);
    setRetouchUndo(null);
  };

  const handleEditorChange = (value: string) => {
    setText(value);
    // Manual edits retire the retouch undo: restoring the pre-rewrite
    // text over them would silently discard the user's own typing.
    setRetouchUndo((undo) => (undo && value !== undo.after ? null : undo));
  };

  // Escape closes the review panel — same gesture as dismissing a dialog.
  useEffect(() => {
    if (proposed === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setProposed(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [proposed]);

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
   * (spec §4.5). Bare names go to Inbox/, the natural collection point;
   * the target is the note reference — before any "|" alias or "#" anchor.
   */
  const createMissingNote = async (target: string): Promise<string | null> => {
    const clean = target.replace(/\.md$/, "").split("#")[0].trim();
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

  /** Delete this note (Explore/NotePage only — daily notes keep theirs). */
  const removeNote = async () => {
    const title = path.replace(/\.md$/, "");
    if (
      !window.confirm(
        `Delete “${title}”? Links pointing to it will stop resolving.`,
      )
    ) {
      return;
    }
    try {
      window.clearTimeout(timer.current);
      await api.deleteNote(path);
      onNotesChanged?.();
      onDeleted?.();
    } catch (err) {
      setError((err as Error).message);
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

  const words = countWords(text);
  const proposedHtml =
    proposed === null ? "" : renderMarkdown(proposed);
  const proposedWords = proposed === null ? 0 : countWords(proposed);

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
          {onDeleted && (
            <button type="button" className="linkbtn danger" onClick={() => void removeNote()}>
              Delete
            </button>
          )}
          {aiEnabled && (
            <button
              type="button"
              className="linkbtn"
              disabled={retouching || proposed !== null || !text.trim()}
              onClick={startRetouch}
            >
              {retouching ? "Retouching…" : "Retouch"}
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
      <div
        className="editor-toolbar"
        role="toolbar"
        aria-label="Formatting"
      >
        <button type="button" title="Bold (Ctrl/Cmd+B)" onClick={() => editorRef.current?.toggleWrap("**")}>
          <strong>B</strong>
        </button>
        <button type="button" title="Italic (Ctrl/Cmd+I)" onClick={() => editorRef.current?.toggleWrap("*")}>
          <em>I</em>
        </button>
        <button type="button" title="Strikethrough" onClick={() => editorRef.current?.toggleWrap("~~")}>
          <s>S</s>
        </button>
        <span className="toolbar-sep" aria-hidden="true" />
        <button type="button" title="Heading (cycles H1–H3)" onClick={() => editorRef.current?.cycleHeading()}>
          H
        </button>
        <button type="button" title="Bullet list" onClick={() => editorRef.current?.toggleLinePrefix("- ")}>
          •
        </button>
        <button type="button" title="Numbered list" onClick={() => editorRef.current?.toggleLinePrefix("1. ")}>
          1.
        </button>
        <button type="button" title="Quote" onClick={() => editorRef.current?.toggleLinePrefix("> ")}>
          &quot;
        </button>
        <button type="button" title="Inline code (Ctrl/Cmd+E)" onClick={() => editorRef.current?.toggleWrap("`")}>
          &lt;/&gt;
        </button>
        <span className="toolbar-sep" aria-hidden="true" />
        <button type="button" title="Horizontal rule" onClick={() => editorRef.current?.insert("---")}>
          —
        </button>
        <button type="button" title="Wikilink (Ctrl/Cmd+K)" onClick={() => editorRef.current?.insertLink()}>
          [[ ]]
        </button>
        <button type="button" title="Table" onClick={() => editorRef.current?.insertTable()}>
          ⊞
        </button>
      </div>
      <div className="editor-shell">
        <Editor
          ref={editorRef}
          value={text}
          notes={notes}
          theme={theme}
          currentPath={path}
          onChange={handleEditorChange}
          onOpenLink={
            onNavigate ? (target) => onNavigate(target) : undefined
          }
          onCreateNote={
            onNotesChanged ? (target) => createMissingNote(target) : undefined
          }
        />
        {proposed !== null && (
          <div className="retouch-review" role="dialog" aria-label="AI retouch review">
            <div className="retouch-head">
              <strong>AI retouch</strong>
              <span className="muted">
                {countWords(retouchBefore.current)} → {proposedWords}{" "}
                {proposedWords === 1 ? "word" : "words"} · review before it
                replaces your text · Esc to cancel
              </span>
            </div>
            <div
              className="retouch-body md-render"
              dangerouslySetInnerHTML={{ __html: proposedHtml }}
            />
            <div className="retouch-actions">
              <button
                type="button"
                className="primary"
                onClick={applyRetouch}
              >
                Apply
              </button>
              <button type="button" onClick={() => setProposed(null)}>
                Cancel
              </button>
              <span className="muted">
                Your original wording is kept until you apply — and Undo stays
                available afterwards.
              </span>
            </div>
          </div>
        )}
      </div>
      <div className="note-foot muted">
        {status ? (
          <span>{status}</span>
        ) : retouchUndo ? (
          <span className="row-inline">
            <span>Retouch applied</span>
            <button type="button" className="linkbtn" onClick={undoRetouch}>
              Undo
            </button>
          </span>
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
