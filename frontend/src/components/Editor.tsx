import { useCallback, useEffect, forwardRef, useImperativeHandle, useMemo,
  useRef, useState, type ComponentProps,
} from "react";
import { createPortal } from "react-dom";
import CodeMirror from "@uiw/react-codemirror";
import { autocompletion } from "@codemirror/autocomplete";
import type {
  Completion,
  CompletionContext,
  CompletionResult,
} from "@codemirror/autocomplete";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { languages } from "@codemirror/language-data";
import { EditorView, keymap } from "@codemirror/view";
import { EditorSelection, Prec } from "@codemirror/state";
import { livePreview, tableCellRows } from "../livePreview";
import { api } from "../api";
import { renderMarkdown } from "../markdown";
import { splitNoteHeader } from "../noteContent";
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

/** Hover delay before a link preview appears (Obsidian uses ~300 ms). */
const PREVIEW_HOVER_MS = 280;

/** Previews cap how much of the target note is fetched and rendered. */
const PREVIEW_MAX_CHARS = 6000;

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
   * Open a note (Ctrl/Cmd+click on a wikilink, rendered or raw — like
   * Obsidian's live preview, where a plain click edits and the modifier
   * follows the link).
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

// ---------------------------------------------------------------------------
// Hover preview (Obsidian's page preview): a floating card near the link
// showing the target note's rendered content, or the URL for external links.

/** Where the popup anchors: the hovered link's bounding box. */
interface PopupAnchor {
  left: number;
  below: number;
  above: number;
}

type LinkPopup =
  | {
      kind: "note";
      key: string;
      title: string;
      path: string;
      loading: boolean;
      html?: string;
      failed?: boolean;
      anchor: PopupAnchor;
    }
  | { kind: "missing"; key: string; body: string; anchor: PopupAnchor }
  | { kind: "external"; key: string; href: string; anchor: PopupAnchor };

function LinkPreviewPopup({ popup }: { popup: LinkPopup }) {
  const width = Math.min(420, window.innerWidth - 16);
  const left = Math.min(
    Math.max(8, popup.anchor.left),
    Math.max(8, window.innerWidth - width - 8),
  );
  // Prefer below the link; flip above it when the viewport is tight.
  let top = popup.anchor.below + 8;
  if (top + 320 > window.innerHeight) {
    top = Math.max(8, popup.anchor.above - 316);
  }
  return createPortal(
    <div
      className="link-preview-pop"
      style={{ left, top, width }}
      role="tooltip"
      // Transparent to the pointer: hovering the card itself never
      // dismisses the preview or blocks clicks into the editor.
      aria-hidden="true"
    >
      {popup.kind === "external" && (
        <>
          <div className="link-preview-head">
            <strong>External link</strong>
          </div>
          <div className="link-preview-body link-preview-plain">
            {popup.href}
          </div>
          <div className="link-preview-foot">Ctrl/Cmd+click to open</div>
        </>
      )}
      {popup.kind === "missing" && (
        <>
          <div className="link-preview-head">
            <strong>{popup.body}</strong>
          </div>
          <div className="link-preview-body link-preview-plain">
            No note in the archive matches this link yet.
          </div>
          <div className="link-preview-foot">
            Type inside the brackets to edit · Ctrl/Cmd+click when it exists
          </div>
        </>
      )}
      {popup.kind === "note" && (
        <>
          <div className="link-preview-head">
            <strong>{popup.title}</strong>
            <span className="link-preview-path">{popup.path}</span>
          </div>
          <div className="link-preview-body md-render">
            {popup.loading ? (
              <span className="muted">Loading preview…</span>
            ) : popup.failed ? (
              <span className="muted">Preview unavailable right now.</span>
            ) : (
              <div dangerouslySetInnerHTML={{ __html: popup.html ?? "" }} />
            )}
          </div>
          <div className="link-preview-foot">
            Ctrl/Cmd+click to open · click to edit
          </div>
        </>
      )}
    </div>,
    document.body,
  );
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

  // Hover preview state: the popup currently shown (or null), the link key
  // it belongs to, the pending hover timer, and a small content cache.
  const [popup, setPopup] = useState<LinkPopup | null>(null);
  const activeKey = useRef<string | null>(null);
  const popupTimer = useRef<number | undefined>(undefined);
  const previewCache = useRef(new Map<string, string>());

  // Clear the hover timer and any popup — mouse-out, scroll, click, Esc.
  const hidePopup = useCallback(() => {
    if (popupTimer.current !== undefined) {
      window.clearTimeout(popupTimer.current);
      popupTimer.current = undefined;
    }
    activeKey.current = null;
    setPopup(null);
  }, []);

  // Esc and Ctrl/Cmd release are window-level concerns: the editor does not
  // have to keep focus for the preview card to close or the cursor style
  // to reset.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") hidePopup();
    };
    const onKeyUp = (event: KeyboardEvent): void => {
      const view = viewRef.current;
      if (!view) return;
      if (event.key === "Control" || event.key === "Meta") {
        view.dom.classList.remove("cm-pointer-cursor");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [hidePopup]);

  useEffect(() => () => {
    if (popupTimer.current !== undefined) {
      window.clearTimeout(popupTimer.current);
    }
  }, []);

  /** Show (after the hover delay) the preview for a rendered link element. */
  const scheduleLinkPreview = useCallback(
    (element: Element) => {
      const body = element.getAttribute("data-wikilink");
      const href = element.getAttribute("data-href");
      if (body === null && href === null) return;
      const key = body !== null ? `wiki:${body}` : `href:${href}`;
      if (activeKey.current === key) return; // already shown or scheduled
      hidePopup();
      const rect = element.getBoundingClientRect();
      const anchor = { left: rect.left, below: rect.bottom, above: rect.top };
      popupTimer.current = window.setTimeout(() => {
        activeKey.current = key;
        if (href !== null) {
          setPopup({ kind: "external", key, href, anchor });
          return;
        }
        const target = resolveLink(
          notesRef.current,
          currentPathRef.current,
          (body ?? "").split("|")[0].trim(),
        );
        if (!target) {
          setPopup({ kind: "missing", key, body: body ?? "", anchor });
          return;
        }
        setPopup({
          kind: "note",
          key,
          title: target.title,
          path: target.path,
          loading: true,
          anchor,
        });
        const cached = previewCache.current.get(target.path);
        if (cached !== undefined) {
          setPopup((p) =>
            p?.kind === "note" && p.key === key
              ? { ...p, loading: false, html: cached }
              : p,
          );
          return;
        }
        api
          .note(target.path)
          .then((detail) => {
            const { body: content } = splitNoteHeader(
              detail.content,
              target.path,
            );
            const clipped =
              content.length > PREVIEW_MAX_CHARS
                ? `${content.slice(0, PREVIEW_MAX_CHARS)}…`
                : content;
            const html = renderMarkdown(clipped);
            if (previewCache.current.size > 40) {
              const oldest = previewCache.current.keys().next().value;
              if (oldest !== undefined) previewCache.current.delete(oldest);
            }
            previewCache.current.set(target.path, html);
            setPopup((p) =>
              p?.kind === "note" && p.key === key
                ? { ...p, loading: false, html }
                : p,
            );
          })
          .catch(() => {
            setPopup((p) =>
              p?.kind === "note" && p.key === key
                ? { ...p, loading: false, failed: true }
                : p,
            );
          });
      }, PREVIEW_HOVER_MS);
    },
    [hidePopup],
  );

  const extensions = useMemo(
    () => [
      // codeLanguages: fenced code blocks parse with the language they name
      // (```python …), lazily loading the mode on first use — syntax
      // highlighting inside the live preview, like Obsidian.
      markdown({ base: markdownLanguage, codeLanguages: languages }),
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

    // The link element (data-wikilink / data-href) an event happened on.
    const linkElementAt = (event: Event): Element | null =>
      event.target instanceof Element
        ? event.target.closest("[data-wikilink], [data-href]")
        : null;

    // ------------------------------------------------------------------
    // Clicks: a plain click edits — CodeMirror places the caret where the
    // user clicked and the block reveals its raw syntax. Ctrl/Cmd+click
    // follows the link instead: wikilinks open the note (rendered or raw,
    // like Obsidian), external links open a new tab. Clicking a rendered
    // table places the caret in the clicked cell.
    view.dom.addEventListener(
      "mousedown",
      (event) => {
        hidePopup();
        if (event.button !== 0) return;
        if (event.ctrlKey || event.metaKey) {
          if (event.shiftKey || event.altKey) return;
          const linkEl = linkElementAt(event);
          const body = linkEl?.getAttribute("data-wikilink") ?? null;
          const href = linkEl?.getAttribute("data-href") ?? null;
          if (body !== null) {
            const target = resolveLink(
              notesRef.current,
              currentPathRef.current,
              body.split("|")[0].trim(),
            );
            if (target && openLinkRef.current) {
              event.preventDefault();
              event.stopPropagation();
              openLinkRef.current(target.path);
            }
            return;
          }
          if (href !== null) {
            event.preventDefault();
            window.open(href, "_blank", "noopener,noreferrer");
            return;
          }
          // Maybe a raw wikilink (the cursor's own block shows raw syntax).
          const pos = view.posAtCoords({
            x: event.clientX,
            y: event.clientY,
          });
          if (pos === null) return;
          const inner = wikilinkBodyAt(view.state.doc, pos);
          if (inner === null) return;
          const target = resolveLink(
            notesRef.current,
            currentPathRef.current,
            inner.split("|")[0].trim(),
          );
          if (target && openLinkRef.current) {
            event.preventDefault();
            event.stopPropagation();
            openLinkRef.current(target.path);
          }
          return;
        }
        if (event.shiftKey || event.altKey) return;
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
                  // Focus first: the intercepted mousedown must not leave the
                  // caret in an unfocused editor.
                  view.focus();
                  view.dispatch({ selection: { anchor: target } });
                  return;
                }
              }
            }
          }
        }
        // Anything else: CodeMirror's default — the caret lands where the
        // user clicked, which is exactly "edit the text there".
      },
      true,
    );

    // ------------------------------------------------------------------
    // Hover: after a short dwell, a floating preview of the target note
    // appears next to the link (Obsidian's page preview).
    view.dom.addEventListener("mouseover", (event) => {
      const linkEl = linkElementAt(event);
      if (linkEl) scheduleLinkPreview(linkEl);
    });
    view.dom.addEventListener("mouseout", (event) => {
      // Leaving a link only hides when the pointer does not hop onto
      // another link right away.
      if (!linkElementAt(event)) return;
      const to = event.relatedTarget;
      const nextLink =
        to instanceof Element
          ? to.closest("[data-wikilink], [data-href]")
          : null;
      if (nextLink && view.dom.contains(nextLink)) return;
      hidePopup();
    });
    view.dom.addEventListener("mouseleave", () => {
      hidePopup();
      view.dom.classList.remove("cm-pointer-cursor");
    });
    view.scrollDOM.addEventListener("scroll", () => hidePopup());

    // ------------------------------------------------------------------
    // While Ctrl/Cmd is held, links show the pointer cursor — even over a
    // raw wikilink (the cursor's own block), since Ctrl+click follows it.
    view.dom.addEventListener("mousemove", (event) => {
      const viaMod = event.ctrlKey || event.metaKey;
      let overLink = linkElementAt(event) !== null;
      if (!overLink && viaMod) {
        const pos = view.posAtCoords({
          x: event.clientX,
          y: event.clientY,
        });
        overLink =
          pos !== null && wikilinkBodyAt(view.state.doc, pos) !== null;
      }
      view.dom.classList.toggle("cm-pointer-cursor", viaMod && overLink);
    });
  }, [hidePopup, scheduleLinkPreview]);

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
    <>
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
      {popup && <LinkPreviewPopup popup={popup} />}
    </>
  );
});

export default Editor;
