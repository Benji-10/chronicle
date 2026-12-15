import {
  forwardRef,
  useImperativeHandle,
  useMemo,
  useRef,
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
  /**
   * Create a missing destination note from wikilink autocomplete (spec §4.5).
   * Receives the typed target, resolves to the created note's path (no .md)
   * or null when creation failed.
   */
  onCreateNote?: (target: string) => Promise<string | null>;
}

/**
 * Wikilink autocomplete: after typing "[[" the archive's note index is
 * offered as completions (spec §4.5). Selecting one inserts the note path
 * plus the closing brackets. When nothing matches, a "create" completion
 * scaffolds the missing note and links it.
 */
function wikilinkCompletionSource(
  notes: NoteInfo[],
  onCreateNote?: (target: string) => Promise<string | null>,
) {
  return (context: CompletionContext): CompletionResult | null => {
    const before = context.matchBefore(/\[\[[^\[\]\n]*/);
    if (!before || (before.from === before.to && !context.explicit)) {
      return null;
    }
    const typed = before.text.slice(2);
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

const Editor = forwardRef<EditorHandle, EditorProps>(function Editor(
  { value, notes, theme, onChange, onCreateNote },
  ref,
) {
  const viewRef = useRef<CMView | null>(null);
  // Keep the latest callback without invalidating the autocompletion config.
  const createRef = useRef(onCreateNote);
  createRef.current = onCreateNote;

  const extensions = useMemo(
    () => [
      markdown({ base: markdownLanguage }),
      autocompletion({
        override: [
          wikilinkCompletionSource(notes, (target) =>
            createRef.current ? createRef.current(target) : Promise.resolve(null),
          ),
        ],
      }),
    ],
    [notes],
  );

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
      onCreateEditor={(view) => {
        viewRef.current = view;
      }}
      basicSetup={{ autocompletion: false, highlightActiveLine: false }}
    />
  );
});

export default Editor;
