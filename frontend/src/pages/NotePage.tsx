import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import BacklinksPanel from "../components/BacklinksPanel";
import NoteView from "../components/NoteView";
import { api } from "../api";
import type { Backlink, NoteInfo, OutgoingLink, RelatedNote } from "../types";

interface NotePageProps {
  notes: NoteInfo[];
  theme: "light" | "dark";
  onNotesChanged: () => void;
}

/** Standalone note view, reached from backlinks, search results or explore. */
export default function NotePage({ notes, theme, onNotesChanged }: NotePageProps) {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const path = params.get("path") ?? "";
  const [backlinks, setBacklinks] = useState<Backlink[]>([]);
  const [outgoing, setOutgoing] = useState<OutgoingLink[]>([]);
  const [related, setRelated] = useState<RelatedNote[]>([]);

  useEffect(() => {
    if (!path) return;
    let cancelled = false;
    api
      .related(path)
      .then((result) => {
        if (cancelled) return;
        setOutgoing(result.outgoing);
        setRelated(result.related);
      })
      .catch(() => {
        if (!cancelled) {
          setOutgoing([]);
          setRelated([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [path, notes]);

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
        onNotesChanged={onNotesChanged}
        onNavigate={(target) =>
          navigate(`/note?path=${encodeURIComponent(target)}`)
        }
        onRenamed={(newPath) => {
          onNotesChanged();
          navigate(`/note?path=${encodeURIComponent(newPath)}`);
        }}
        onDeleted={() => navigate("/explore")}
      />
      <BacklinksPanel backlinks={backlinks} outgoing={outgoing} related={related} />
    </div>
  );
}
