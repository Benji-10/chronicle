import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import BacklinksPanel from "../components/BacklinksPanel";
import NoteView from "../components/NoteView";
import type { Backlink, NoteInfo } from "../types";

interface NotePageProps {
  notes: NoteInfo[];
  theme: "light" | "dark";
}

/** Standalone note view, reached from backlinks, search results or explore. */
export default function NotePage({ notes, theme }: NotePageProps) {
  const [params] = useSearchParams();
  const path = params.get("path") ?? "";
  const [backlinks, setBacklinks] = useState<Backlink[]>([]);

  if (!path) {
    return <div className="pane muted">No note selected.</div>;
  }
  return (
    <div className="note-page">
      <NoteView
        key={path}
        path={path}
        notes={notes}
        theme={theme}
        onBacklinks={setBacklinks}
      />
      <BacklinksPanel backlinks={backlinks} />
    </div>
  );
}
