import { useCallback, forwardRef, useImperativeHandle, useMemo, useRef,
  type ComponentProps,
} from "react";
import CodeMirror from "@uiw/react-codemirror";
import { autocompletion } from "@codemirror/autocomplete";
import type {
  Completion,
  CompletionContext,
  CompletionResult,
} from "@codemirror/autocomplete";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorView } from "@codemirror/view";
import { livePreview } from "../livePreview";
import type { NoteInfo } from "../types";

/** Imperative surface used by the note toolbar (e.g. attachment insertion). */
export interface EditorHandle {
  /** Insert text at the cursor (newline-padded on a non-empty line). */
  insert: (text: string) => void;
}

/** Type of the CodeMirror view instance, without importing its package. */
type CMView = Parameters<
  NonNullable<ComponentProps<typeof CodeMirror>["onCreateEditor"]>
>[0];

interface EditorProps {
  value: string;
  notes: NoteInfo[];
  theme: "light" | "dark";
  onChange: (value: string) => void;
  /** Path of the note being edited — resolves [[#Heading]] same-note links. */
  currentPath?: string;
  /**
   * Create a missing destination note from wikilink autocomplete (spec §4.5).
   * Receives the typed target, resolves to the created note's path (no .md)
   * or null when creation failed.
   */
  onCreateNote?: (target: string) => Promise<string | null>;
  /**
   * Open a note (Ctrl/Cmd+click on a wikilink, like Obsidian's live preview).
   * Receives the destination's full path (with .md).
   */
  onOpenLink?: (path: string) => void;
}

/**
 * Resolve a typed wikilink note part client-side, mirroring the backend:
 * exact path → alias → unique bare name. Returns null when it cannot be
 * resolved (broken or ambiguous).
 */
export function findNoteForTarget(
  notes: NoteInfo[],
  target: string,
): NoteInfo | null {
  const norm = target.trim().replace(/\\/g, "/");
  if (!norm) return null;
  const withoutMd = norm.replace(/\.md$/i, "");
  const byPath = notes.find(
    (note) => note.path.replace(/\.md$/, "") === withoutMd,
  );
  if (byPath) return byPath;
  const byAlias = notes.find((note) => note.aliases.includes(withoutMd));
  if (byAlias) return byAlias;
  const name = withoutMd.split("/").pop() ?? "";
  const byName = notes.filter(
    (note) => note.path.replace(/\.md$/, "").split("/").pop() === name,
  );
  return byName.length === 1 ? byName[0] : null;
}

/** Resolve a full link body (note part + optional anchor) to a note. */
function resolveLink(
  notes: NoteInfo[],
  currentPath: string | undefined,
  link: string,
): NoteInfo | null {
  const hash = link.indexOf("#");
  const notePart = (hash === -1 ? link : link.slice(0, hash)).trim();
  if (!notePart) {
    // [[#Heading]] — a heading of the note being edited.
    return currentPath
      ? notes.find((note) => note.path === currentPath) ?? null
      : null;
  }
  return findNoteForTarget(notes, notePart);
}

/**
 * Wikilink autocomplete (spec §4.5), Obsidian-style:
 *  - after "[[": the archive's note index, plus a "create" completion when
 *    the typed target matches nothing;
 *  - after "[[Note#" (or a bare "[[#"): that note's headings — "# lists all
 *    the headings in that note" — completing Note#Heading links.
 */
function wikilinkCompletionSource(
  notes: NoteInfo[],
  currentPath: string | undefined,
  onCreateNote?: (target: string) => Promise<string | null>,
) {
  return (context: CompletionContext): CompletionResult | null => {
    const before = context.matchBefore(/\[\[[^\[\]\n]*/);
    if (!before || (before.from === before.to && !context.explicit)) {
      return null;
    }
    const typed = before.text.slice(2);
    const hash = typed.lastIndexOf("#");
    if (hash >= 0) {
      return headingCompletions(notes, currentPath, typed, hash, before);
    }
    const trimmed = typed.trim();
    const options: Completion[] = notes
      .filter((note) => {
        if (!trimmed) return true;
        const haystack = `${note.path} ${note.title} ${note.aliases.join(" ")}`.toLowerCase();
        return haystack.includes(trimmed.toLowerCase());
      })
      .slice(0, 50)
      .map((note) => ({
        label: note.path.replace(/\.md$/, ""),
        detail: note.type,
        apply: `${note.path.replace(/\.md$/, "")}]]`,
      }));
    // Offer note creation only when the typed target truly matches nothing:
    // a bare-name duplicate would make wikilink resolution ambiguous.
    const existsAlready =
      !trimmed ||
      notes.some((note) => {
        const target = trimmed.toLowerCase();
        return (
          note.path.replace(/\.md$/, "").toLowerCase() === target ||
          note.title.toLowerCase() === target ||
          note.aliases.some((alias) => alias.toLowerCase() === target)
        );
      });
    if (onCreateNote && trimmed && !existsAlready) {
      options.push({
        label: `Create “${trimmed}”`,
        detail: "new note",
        apply: (view, _completion, from, to) => {
          // Close the wikilink immediately; scaffold the note in the
          // background (bare-name links resolve to it once created).
          view.dispatch({
            changes: { from, to, insert: `${trimmed}]]` },
          });
          void onCreateNote(trimmed);
        },
      });
    }
    if (options.length === 0) return null;
    return { from: before.from + 2, options, validFor: /^[^\[\]\n]*$/ };
  };
}

/**
 * Headings of the note referenced inside "[[Note#…". "[[#…" (no note part)
 * offers the headings of the note being edited. Selecting one completes the
 * link, normalising the note part to the resolved path.
 */
function headingCompletions(
  notes: NoteInfo[],
  currentPath: string | undefined,
  typed: string,
  hash: number,
  before: { from: number; text: string },
): CompletionResult | null {
  const notePart = typed.slice(0, hash).trim();
  const headingQuery = typed.slice(hash + 1).trim().toLowerCase();
  const target = notePart
    ? findNoteForTarget(notes, notePart)
    : currentPath
      ? notes.find((note) => note.path === currentPath) ?? null
      : null;
  if (!target) return null;
  const options = target.headings
    .filter((heading) =>
      headingQuery ? heading.toLowerCase().includes(headingQuery) : true,
    )
    .slice(0, 50)
    .map((heading) => ({
      label: heading,
      detail: `heading in ${target.title}`,
      apply: notePart
        ? `${target.path.replace(/\.md$/, "")}#${heading}]]`
        : `#${heading}]]`,
    }));
  if (options.length === 0) return null;
  return { from: before.from + 2, options, validFor: /^[^\[\]\n]*$/ };
}

/** The inner body of the [[…]] link containing *pos*, or null. */
function wikilinkBodyAt(doc: CMView["state"]["doc"], pos: number): string | null {
  const line = doc.lineAt(pos);
  const upToCursor = line.text.slice(0, pos - line.from);
  const start = upToCursor.lastIndexOf("[[");
  if (start === -1) return null;
  const rest = line.text.slice(start + 2);
  const end = rest.indexOf("]]");
  if (end === -1) return null;
  if (pos - line.from > start + 2 + end) return null; // cursor past the ]]
  const inner = rest.slice(0, end);
  if (!inner || inner.includes("[")) return null;
  return inner;
}

const Editor = forwardRef<EditorHandle, EditorProps>(function Editor(
  { value, notes, theme, onChange, currentPath, onCreateNote, onOpenLink },
  ref,
) {
  const viewRef = useRef<CMView | null>(null);
  // Keep the latest callbacks without invalidating the autocompletion config.
  const createRef = useRef(onCreateNote);
  createRef.current = onCreateNote;
  const openLinkRef = useRef(onOpenLink);
  openLinkRef.current = onOpenLink;
  const notesRef = useRef(notes);
  notesRef.current = notes;
  const currentPathRef = useRef(currentPath);
  currentPathRef.current = currentPath;

  const extensions = useMemo(
    () => [
      markdown({ base: markdownLanguage }),
      // Long lines wrap instead of overflowing the editor horizontally.
      EditorView.lineWrapping,
      // Prose, not code: re-enable the phone's autocorrect and the
      // suggestion strip above the keyboard. CodeMirror hard-disables
      // native text correction on its content DOM (autocorrect,
      // autocapitalize, spellcheck and Apple's writingsuggestions are
      // all off by default — it is a code editor); a journal wants them
      // back on, so the mobile keyboard again fixes typos as you type.
      EditorView.contentAttributes.of({
        autocorrect: "on",
        autocapitalize: "sentences",
        spellcheck: "true",
        writingsuggestions: "true",
      }),
      // Obsidian-style live rendering of markdown on lines the cursor is
      // not on; the cursor's block always shows raw syntax.
      livePreview(),
      autocompletion({
        override: [
          wikilinkCompletionSource(notes, currentPath, (target) =>
            createRef.current ? createRef.current(target) : Promise.resolve(null),
          ),
        ],
      }),
    ],
    [notes, currentPath],
  );

  const handleCreateEditor = useCallback((view: CMView) => {
    viewRef.current = view;
    // Ctrl/Cmd+click a wikilink to open the note it points to — the
    // editor-side counterpart of Obsidian's clickable links. Registered on
    // the editor root in the *capture* phase, so it intercepts before
    // CodeMirror's own mousedown handling on the content element (which
    // would turn Ctrl+click into a secondary selection instead).
    view.dom.addEventListener(
      "mousedown",
      (event) => {
        if (!(event.ctrlKey || event.metaKey)) return;
        if (!openLinkRef.current) return;
        const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
        if (pos === null) return;
        const inner = wikilinkBodyAt(view.state.doc, pos);
        if (inner === null) return;
        const target = resolveLink(
          notesRef.current,
          currentPathRef.current,
          inner.split("|")[0].trim(),
        );
        if (!target) return;
        event.preventDefault();
        event.stopPropagation();
        openLinkRef.current(target.path);
      },
      true,
    );
  }, []);

  useImperativeHandle(ref, () => ({
    insert: (text: string) => {
      const view = viewRef.current;
      if (!view) return;
      const pos = view.state.selection.main.from;
      const line = view.state.doc.lineAt(pos);
      const prefix = line.text.trim() === "" ? "" : "\n";
      view.dispatch({
        changes: { from: pos, insert: `${prefix}${text}\n` },
      });
    },
  }));

  return (
    <CodeMirror
      value={value}
      theme={theme}
      height="100%"
      style={{ height: "100%", fontSize: 15 }}
      extensions={extensions}
      onChange={onChange}
      onCreateEditor={handleCreateEditor}
      // No line numbers or code folding: the note editor reads as prose
      // (Obsidian's live preview), not as a code editor.
      basicSetup={{
        autocompletion: false,
        highlightActiveLine: false,
        lineNumbers: false,
        foldGutter: false,
      }}
    />
  );
});

export default Editor;
