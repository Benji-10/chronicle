import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import BacklinksPanel from "../components/BacklinksPanel";
import FolderTree from "../components/FolderTree";
import NoteView from "../components/NoteView";
import { api } from "../api";
import type { Backlink, NoteInfo, TreeNode } from "../types";

interface ExploreProps {
  notes: NoteInfo[];
  theme: "light" | "dark";
  onNotesChanged: () => void;
}

/** Browse the archive by folder; create notes (spec §5.5). */
export default function Explore({ notes, theme, onNotesChanged }: ExploreProps) {
  const [params, setParams] = useSearchParams();
  const selected = params.get("path") ?? "";
  const [tree, setTree] = useState<TreeNode | null>(null);
  const [backlinks, setBacklinks] = useState<Backlink[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .tree()
      .then(setTree)
      .catch(() => setTree(null));
  }, [notes]);

  const createNote = async () => {
    const path = window.prompt(
      "New note path, relative to the archive (e.g. People/Quynn.md)",
    );
    if (!path) return;
    try {
      await api.createNote(path.trim());
      onNotesChanged();
      setParams({ path: path.trim() });
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <div className="explore">
      <aside className="explore-tree panel">
        <div className="explore-head">
          <h3>Archive</h3>
          <button type="button" onClick={() => void createNote()}>
            + New note
          </button>
        </div>
        {tree ? (
          <FolderTree
            node={tree}
            selectedPath={selected}
            onSelect={(path) => setParams({ path })}
          />
        ) : (
          <p className="muted">Loading…</p>
        )}
      </aside>
      <main className="explore-main">
        {error && <p className="error-text">{error}</p>}
        {selected ? (
          <>
            <NoteView
              key={selected}
              path={selected}
              notes={notes}
              theme={theme}
              onBacklinks={setBacklinks}
            />
            <BacklinksPanel backlinks={backlinks} />
          </>
        ) : (
          <div className="pane muted">
            Pick a note from the archive, or create a new one.
          </div>
        )}
      </main>
    </div>
  );
}
