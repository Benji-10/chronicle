import { useMemo } from "react";
import CodeMirror from "@uiw/react-codemirror";
import { autocompletion } from "@codemirror/autocomplete";
import type {
  CompletionContext,
  CompletionResult,
} from "@codemirror/autocomplete";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import type { NoteInfo } from "../types";

/**
 * Wikilink autocomplete: after typing "[[" the archive's note index is
 * offered as completions (spec §4.5). Selecting one inserts the note path
 * plus the closing brackets.
 */
function wikilinkCompletionSource(notes: NoteInfo[]) {
  return (context: CompletionContext): CompletionResult | null => {
    const before = context.matchBefore(/\[\[[^\[\]\n]*/);
    if (!before || (before.from === before.to && !context.explicit)) {
      return null;
    }
    const typed = before.text.slice(2).toLowerCase();
    const options = notes
      .filter((note) => {
        if (!typed) return true;
        const haystack = `${note.path} ${note.title} ${note.aliases.join(" ")}`.toLowerCase();
        return haystack.includes(typed);
      })
      .slice(0, 50)
      .map((note) => ({
        label: note.path.replace(/\.md$/, ""),
        detail: note.type,
        apply: `${note.path.replace(/\.md$/, "")}]]`,
      }));
    if (options.length === 0) return null;
    return { from: before.from + 2, options, validFor: /^[^\[\]\n]*$/ };
  };
}

interface EditorProps {
  value: string;
  notes: NoteInfo[];
  theme: "light" | "dark";
  onChange: (value: string) => void;
}

export default function Editor({ value, notes, theme, onChange }: EditorProps) {
  const extensions = useMemo(
    () => [
      markdown({ base: markdownLanguage }),
      autocompletion({ override: [wikilinkCompletionSource(notes)] }),
    ],
    [notes],
  );
  return (
    <CodeMirror
      value={value}
      theme={theme}
      height="100%"
      style={{ height: "100%", fontSize: 15 }}
      extensions={extensions}
      onChange={onChange}
      basicSetup={{ autocompletion: false, highlightActiveLine: false }}
    />
  );
}
