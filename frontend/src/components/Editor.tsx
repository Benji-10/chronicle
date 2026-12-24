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
import { EditorView, keymap } from "@codemirror/view";
import { EditorSelection, Prec } from "@codemirror/state";
import { livePreview, tableCellRows } from "../livePreview";
import type { NoteInfo } from "../types";

/**
 * Prose, not code: CodeMirror ships as a code editor and turns the
 * keyboard's text correction off by default; the journal wants it back
 * (spec §5.3). One module-level object, so the editor is never reconfigured
 * mid-typing — a fresh object identity per render made @uiw/react-codemirror
 * rebuild its extension set on every keystroke.
 */
const EDITOR_BASIC_SETUP = {
  autocompletion: false,
  highlightActiveLine: false,
  lineNumbers: false,
  foldGutter: false,
} as const;

/** A 2-column GFM table scaffold (formatting toolbar → table button). */
const TABLE_SCAFFOLD = "| Column | Column |\n| --- | --- |\n|   |   |";

/** Imperative surface used by the note toolbar (formatting, attachments). */
export interface EditorHandle {
  /** Insert text at the cursor (newline-padded on a non-empty line). */
  insert: (text: string) => void;
  /** Toggle an inline wrap ("**", "*", "~~", "`") around the selection. */
  toggleWrap: (mark: string) => void;
  /** Toggle a line prefix ("- ", "> ") on the selected lines. */
  toggleLinePrefix: (prefix: string) => void;
  /** Cycle the first selected line's ATX heading: 1 → 2 → 3 → none. */
  cycleHeading: () => void;
  /** Start a wikilink at the cursor (selected text becomes its target). */
  insertLink: () => void;
  /** Insert a 2-column GFM table scaffold at the cursor. */
  insertTable: () => void;
  focus: () => void;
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
   * Receives the typed target (before any "|" alias), resolves to the created
   * note's path (no .md) or null when creation failed.
   */
  onCreateNote?: (target: string) => Promise<string | null>;
  /**
   * Open a note (click on a rendered wikilink, or Ctrl/Cmd+click on a raw
   * one, like Obsidian's live preview). Receives the destination's full path
   * (with .md).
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
 * Split a typed link body at the first "|": the target note reference and
 * the alias being drafted after it (`[[Note#Heading|Alias]]`).
 */
function splitAliasDraft(typed: string): { target: string; alias: string } {
  const pipe = typed.indexOf("|");
  if (pipe === -1) return { target: typed, alias: "" };
  return { target: typed.slice(0, pipe), alias: typed.slice(pipe + 1) };
}

/** Re-close a link body, re-attaching a drafted alias. */
function withAlias(body: string, alias: string): string {
  return alias ? `${body}|${alias}` : body;
}

/**
 * Wikilink autocomplete (spec §4.5), Obsidian-style:
 *  - after "[[": the archive's note index, plus a "create" completion when
 *    the typed target matches nothing;
 *  - after "[[Note#" (or a bare "[[#"): that note's headings — "# lists all
 *    the headings in that note" — completing Note#Heading links.
 *
 * The text before any "|" is the note reference; the text after is the
 * alias. Filtering and note creation work on the reference only — typing
 * `[[Occular Anatomy|Prescription` offers to create "Occular Anatomy", not
 * a note named after the whole string.
 *
 * Results deliberately carry no `validFor`: the option list depends on the
 * query (the create label embeds the typed reference), so the source must
 * re-run on every keystroke. Keeping a stale result instead made the
 * client-side fuzzy filter drop the create option on the next keypress,
 * closing the popup and reopening it only every other keystroke.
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
    const bodyStart = before.from + 2;
    const hash = typed.lastIndexOf("#");
    if (hash >= 0) {
      return headingCompletions(notes, currentPath, typed, hash, bodyStart);
    }
    const { target: typedTarget, alias } = splitAliasDraft(typed);
    const trimmed = typedTarget.trim();
    const query = trimmed.toLowerCase();
    const options: Completion[] = notes
      .filter((note) => {
        if (!query) return true;
        const haystack =
          `${note.path} ${note.title} ${note.aliases.join(" ")}`.toLowerCase();
        return haystack.includes(query);
      })
      .slice(0, 50)
      .map((note) => ({
        label: note.path.replace(/\.md$/, ""),
        detail: note.type,
        apply: `${withAlias(note.path.replace(/\.md$/, ""), alias)}]]`,
      }));
    // Offer note creation only when the typed target truly matches nothing:
    // a bare-name duplicate would make wikilink resolution ambiguous.
    const existsAlready =
      !trimmed ||
      notes.some((note) => {
        return (
          note.path.replace(/\.md$/, "").toLowerCase() === query ||
          note.title.toLowerCase() === query ||
          note.aliases.some((name) => name.toLowerCase() === query)
        );
      });
    if (onCreateNote && trimmed && !existsAlready) {
      options.push({
        label: `Create “${trimmed}”`,
        detail: "new note",
        apply: (view, _completion, from, to) => {
          // Close the wikilink (keeping the alias draft); scaffold the note
          // in the background (bare-name links resolve to it once created).
          view.dispatch({
            changes: { from, to, insert: `${withAlias(trimmed, alias)}]]` },
          });
          void onCreateNote(trimmed);
        },
      });
    }
    if (options.length === 0) return null;
    // The client-side query must be the note reference, never the alias
    // draft after the pipe — and the framework's fuzzy pass is skipped
    // entirely (`filter: false`): this source refilters on every keystroke
    // (no validFor), so the fuzzy pass would only kill options at spaces
    // and pipes — the popup's "every other keypress" vanishing act.
    return {
      from: bodyStart,
      to: alias ? bodyStart + typed.indexOf("|") : undefined,
      options,
      filter: false,
    };
  };
}

/**
 * Headings of the note referenced inside "[[Note#…". "[[#…" (no note part)
 * offers the headings of the note being edited. Selecting one completes the
 * link, normalising the note part to the resolved path and keeping any
 * alias drafted after "|".
 */
function headingCompletions(
  notes: NoteInfo[],
  currentPath: string | undefined,
  typed: string,
  hash: number,
  bodyStart: number,
): CompletionResult | null {
  const notePart = typed.slice(0, hash).trim();
  const { target: headingDraft, alias } = splitAliasDraft(typed.slice(hash + 1));
  const headingQuery = headingDraft.trim().toLowerCase();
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
        ? `${withAlias(
            `${target.path.replace(/\.md$/, "")}#${heading}`,
            alias,
          )}]]`
        : `${withAlias(`#${heading}`, alias)}]]`,
    }));
  if (options.length === 0) return null;
  // Query boundary: the heading draft before any "|" alias — see the note
  // completion above for why the framework filter is off.
  return {
    from: bodyStart,
    to: bodyStart + hash,
    options,
    filter: false,
  };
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

/**
 * Whether *pos* sits in a block the live preview currently renders (the
 * cursor's own block always shows raw syntax; an unfocused editor renders
 * everything).
 */
function isLineRendered(view: CMView, pos: number): boolean {
  if (!view.hasFocus) return true;
  const { doc } = view.state;
  const clicked = doc.lineAt(pos).number;
  for (const range of view.state.selection.ranges) {
    const first = doc.lineAt(range.from).number;
    const last = doc.lineAt(range.to).number;
    if (clicked >= first && clicked <= last) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Formatting primitives (toolbar + keyboard shortcuts). Each takes the view
// and returns whether it consumed the event.

function toggleWrap(view: CMView, mark: string): boolean {
  const { state } = view;
  const transaction = state.changeByRange((range) => {
    const text = state.sliceDoc(range.from, range.to);
    const isWrapped =
      text.length >= mark.length * 2 &&
      text.startsWith(mark) &&
      text.endsWith(mark);
    if (isWrapped) {
      const inner = text.slice(mark.length, text.length - mark.length);
      return {
        changes: { from: range.from, to: range.to, insert: inner },
        range: EditorSelection.range(
          range.from,
          Math.max(range.from, range.to - mark.length),
        ),
      };
    }
    return {
      changes: { from: range.from, to: range.to, insert: `${mark}${text}${mark}` },
      range: EditorSelection.range(
        range.from + mark.length,
        range.to + mark.length,
      ),
    };
  });
  view.dispatch(transaction, { scrollIntoView: true, userEvent: "input" });
  return true;
}

function toggleLinePrefix(view: CMView, prefix: string): boolean {
  const { state } = view;
  const { from, to } = state.selection.main;
  const first = state.doc.lineAt(from).number;
  const last = state.doc.lineAt(to).number;
  const has = (text: string) => text.startsWith(prefix);
  const allPrefixed =
    Array.from({ length: last - first + 1 }, (_, i) =>
      has(state.doc.line(first + i).text),
    ).every(Boolean) && state.doc.line(first).text.trim() !== "";
  const changes: Array<{ from: number; to: number; insert: string }> = [];
  for (let n = first; n <= last; n += 1) {
    const line = state.doc.line(n);
    if (allPrefixed) {
      if (has(line.text)) {
        changes.push({
          from: line.from,
          to: Math.min(line.from + prefix.length, line.to),
          insert: "",
        });
      }
    } else if (!has(line.text)) {
      changes.push({ from: line.from, to: line.from, insert: prefix });
    }
  }
  view.dispatch({ changes, userEvent: "input" });
  return true;
}

function cycleHeading(view: CMView): boolean {
  const { state } = view;
  const line = state.doc.lineAt(state.selection.main.from);
  const current = /^(#{1,6})[ \t]/.exec(line.text);
  const level = current ? current[1].length : 0;
  const next = level >= 3 ? 0 : level + 1;
  const stripped = line.text.replace(/^#{1,6}[ \t]+/, "");
  const insert = next === 0 ? stripped : `${"#".repeat(next)} ${stripped}`;
  view.dispatch({
    changes: { from: line.from, to: line.to, insert },
    selection: { anchor: line.from + insert.length },
    userEvent: "input",
  });
  return true;
}

function insertWikilink(view: CMView): boolean {
  const { from, to } = view.state.selection.main;
  const selected = view.state.sliceDoc(from, to);
  view.dispatch({
    changes: { from, to, insert: `[[${selected}]]` },
    selection: { anchor: from + 2 + selected.length },
    scrollIntoView: true,
    userEvent: "input",
  });
  return true;
}

/** Insert at the cursor, padded with a newline on a non-empty line. */
function insertAtCursor(view: CMView, text: string): boolean {
  const pos = view.state.selection.main.from;
  const line = view.state.doc.lineAt(pos);
  const prefix = line.text.trim() === "" ? "" : "\n";
  view.dispatch({
    changes: { from: pos, insert: `${prefix}${text}\n` },
    selection: { anchor: pos + prefix.length + text.length + 1 },
    userEvent: "input",
  });
  return true;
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
  // A stable identity keeps @uiw/react-codemirror from reconfiguring the
  // editor on every render of the parent (NoteView re-renders per keystroke).
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const handleChange = useCallback(
    (next: string) => onChangeRef.current(next),
    [],
  );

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
      // Obsidian's core formatting shortcuts.
      Prec.high(
        keymap.of([
          { key: "Mod-b", run: (view: CMView) => toggleWrap(view, "**") },
          { key: "Mod-i", run: (view: CMView) => toggleWrap(view, "*") },
          { key: "Mod-e", run: (view: CMView) => toggleWrap(view, "`") },
          { key: "Mod-k", run: insertWikilink },
        ]),
      ),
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
    // Click a wikilink to open the note it points to — the editor-side
    // counterpart of Obsidian's clickable links. A plain click opens only
    // *rendered* links (the cursor's own block shows raw syntax, where a
    // click should place the caret); Ctrl/Cmd+click works anywhere.
    // Clicking a rendered table places the caret in the clicked cell.
    // Registered on the editor root in the *capture* phase, so it
    // intercepts before CodeMirror's own mousedown handling on the
    // content element (which would turn Ctrl+click into a secondary
    // selection instead).
    view.dom.addEventListener(
      "mousedown",
      (event) => {
        if (event.button !== 0) return;
        // A rendered table: the widget replaces the source lines, so map
        // the clicked cell back to its position in the raw markdown —
        // the widget disappears with the caret in exactly that cell.
        if (event.target instanceof Element) {
          const cellEl = event.target.closest("td, th");
          const rowEl = cellEl?.parentElement ?? null;
          const tableEl = rowEl?.parentElement?.parentElement ?? null;
          if (cellEl && rowEl && tableEl && view.dom.contains(tableEl)) {
            const rowIndex = Array.from(
              tableEl.querySelectorAll<HTMLElement>("tr"),
            ).indexOf(rowEl);
            const colIndex = Array.from(rowEl.children).indexOf(cellEl);
            if (rowIndex >= 0 && colIndex >= 0) {
              const pos = view.posAtCoords({
                x: event.clientX,
                y: event.clientY,
              });
              if (pos !== null) {
                const cellRows = tableCellRows(view.state, pos);
                // Short rows render padded — fall back to the row's first cell.
                const row = cellRows[rowIndex];
                const target = row?.[colIndex] ?? row?.[0];
                if (target !== undefined) {
                  event.preventDefault();
                  event.stopPropagation();
                  view.dispatch({ selection: { anchor: target } });
                  return;
                }
              }
            }
          }
        }
        if (event.shiftKey || event.altKey) return;
        const viaModifier = event.ctrlKey || event.metaKey;
        const openLink = openLinkRef.current;
        if (!openLink) return;
        const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
        if (pos === null) return;
        const inner = wikilinkBodyAt(view.state.doc, pos);
        if (inner === null) return;
        if (!viaModifier && !isLineRendered(view, pos)) return;
        const target = resolveLink(
          notesRef.current,
          currentPathRef.current,
          inner.split("|")[0].trim(),
        );
        if (!target) return;
        event.preventDefault();
        event.stopPropagation();
        openLink(target.path);
      },
      true,
    );
  }, []);

  useImperativeHandle(ref, () => ({
    insert: (text: string) => {
      const view = viewRef.current;
      if (!view) return;
      insertAtCursor(view, text);
    },
    toggleWrap: (mark: string) => {
      const view = viewRef.current;
      if (view) toggleWrap(view, mark);
    },
    toggleLinePrefix: (prefix: string) => {
      const view = viewRef.current;
      if (view) toggleLinePrefix(view, prefix);
    },
    cycleHeading: () => {
      const view = viewRef.current;
      if (view) cycleHeading(view);
    },
    insertLink: () => {
      const view = viewRef.current;
      if (view) insertWikilink(view);
    },
    insertTable: () => {
      const view = viewRef.current;
      if (view) insertAtCursor(view, TABLE_SCAFFOLD);
    },
    focus: () => {
      viewRef.current?.focus();
    },
  }));

  return (
    <CodeMirror
      value={value}
      theme={theme}
      height="100%"
      style={{ height: "100%", fontSize: 15 }}
      extensions={extensions}
      onChange={handleChange}
      onCreateEditor={handleCreateEditor}
      // No line numbers or code folding: the note editor reads as prose
      // (Obsidian's live preview), not as a code editor.
      basicSetup={EDITOR_BASIC_SETUP}
    />
  );
});

export default Editor;
