import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import BacklinksPanel from "../components/BacklinksPanel";
import ContextMenu, { type MenuItem } from "../components/ContextMenu";
import FolderTree from "../components/FolderTree";
import NoteView from "../components/NoteView";
import Statistics from "../components/Statistics";
import Timeline from "../components/Timeline";
import { api } from "../api";
import { splitNoteHeader } from "../noteContent";
import type {
  Backlink,
  NoteInfo,
  OutgoingLink,
  RelatedNote,
  TreeNode,
} from "../types";

/** Where the open actions menu is anchored (viewport coordinates). */
interface MenuState {
  kind: "note" | "folder";
  path: string;
  x: number;
  y: number;
}

/** Top-level archive categories (spec §5.5), mirroring the folder skeleton. */
const CATEGORIES = ["People", "Ideas", "Projects", "Activities", "Places", "Events"];

const TABS = [
  { id: "browse", label: "Browse" },
  { id: "timeline", label: "Timeline" },
  { id: "stats", label: "Statistics" },
] as const;

type TabId = (typeof TABS)[number]["id"];

interface ExploreProps {
  notes: NoteInfo[];
  theme: "light" | "dark";
  onNotesChanged: () => void;
}

/**
 * Explore (spec §5.5, §10 Phase 4): browse the archive by folder and by
 * category (with mention counts), walk the timeline, and read the archive's
 * statistics. Selecting a note opens it with its backlinks, outgoing links
 * and related notes.
 */
export default function Explore({ notes, theme, onNotesChanged }: ExploreProps) {
  const [params, setParams] = useSearchParams();
  const selected = params.get("path") ?? "";
  const tab = (params.get("tab") as TabId | null) ?? "browse";
  const category = params.get("cat");
  const [tree, setTree] = useState<TreeNode | null>(null);
  const [backlinks, setBacklinks] = useState<Backlink[]>([]);
  const [outgoing, setOutgoing] = useState<OutgoingLink[]>([]);
  const [related, setRelated] = useState<RelatedNote[]>([]);
  const [mentions, setMentions] = useState<Record<string, number>>({});
  const [error, setError] = useState<string | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);

  useEffect(() => {
    api
      .tree()
      .then(setTree)
      .catch(() => setTree(null));
  }, [notes]);

  // Mention counts come from /api/stats (one server-side pass, not N).
  useEffect(() => {
    api
      .stats()
      .then((result) => setMentions(result.mentions))
      .catch(() => setMentions({}));
  }, [notes]);

  useEffect(() => {
    if (!selected) {
      setOutgoing([]);
      setRelated([]);
      return;
    }
    let cancelled = false;
    api
      .related(selected)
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
  }, [selected, notes]);

  /** Merge a patch into the current search params. */
  const updateParams = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) next.delete(key);
      else next.set(key, value);
    }
    setParams(next);
  };

  const createNote = async () => {
    const path = window.prompt(
      "New note path, relative to the archive (e.g. People/Quynn.md)",
    );
    if (!path) return;
    try {
      await api.createNote(path.trim());
      onNotesChanged();
      updateParams({ path: path.trim(), cat: null });
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  /** New note with the folder pre-filled (the tree's folder menu). */
  const createNoteIn = async (folder: string) => {
    const prefix = folder ? `${folder}/` : "";
    const path = window.prompt(
      `New note path, relative to the archive (e.g. ${prefix}New note.md)`,
      prefix,
    );
    if (!path) return;
    try {
      await api.createNote(path.trim());
      onNotesChanged();
      updateParams({ path: path.trim(), cat: null });
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  /** Rename a note from the tree's menu. */
  const renameFrom = async (path: string) => {
    const newPath = window.prompt(
      "New note path, relative to the archive",
      path,
    );
    if (!newPath || newPath.trim() === path) return;
    try {
      const result = await api.renameNote(path, newPath.trim());
      onNotesChanged();
      if (selected === path) updateParams({ path: result.path });
    } catch (err) {
      setError((err as Error).message);
    }
  };

  /** Copy a note's body to "… copy.md" beside it, with fresh metadata. */
  const duplicateNote = async (path: string) => {
    try {
      const detail = await api.note(path);
      // createNote writes its own frontmatter, so only the body is copied.
      const { body } = splitNoteHeader(detail.content, path);
      const slash = path.lastIndexOf("/");
      const folder = slash === -1 ? "" : `${path.slice(0, slash)}/`;
      const stem = path.slice(folder.length).replace(/\.md$/, "");
      const taken = new Set(notes.map((note) => note.path));
      let candidate = `${folder}${stem} copy.md`;
      let n = 2;
      while (taken.has(candidate)) {
        candidate = `${folder}${stem} copy ${n}.md`;
        n += 1;
      }
      await api.createNote(candidate, body);
      onNotesChanged();
      updateParams({ path: candidate, cat: null });
    } catch (err) {
      setError((err as Error).message);
    }
  };

  /** Delete a note from the tree's menu (with confirmation). */
  const deleteFrom = async (path: string) => {
    const title = path.replace(/\.md$/, "");
    if (
      !window.confirm(
        `Delete “${title}”? Links pointing to it will stop resolving.`,
      )
    ) {
      return;
    }
    try {
      await api.deleteNote(path);
      onNotesChanged();
      if (selected === path) updateParams({ path: null });
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const categoryNotes = useMemo(() => {
    if (!category) return [];
    const prefix = `${category}/`;
    return notes
      .filter((note) => note.path.startsWith(prefix))
      .sort((a, b) => a.title.localeCompare(b.title));
  }, [notes, category]);

  return (
    <div className="explore">
      <div className="explore-top">
        <div className="tabs" role="tablist">
          {TABS.map((entry) => (
            <button
              key={entry.id}
              type="button"
              role="tab"
              aria-selected={tab === entry.id}
              className={tab === entry.id ? "tab active" : "tab"}
              onClick={() => updateParams({ tab: entry.id })}
            >
              {entry.label}
            </button>
          ))}
        </div>
        {tab === "browse" && (
          <button type="button" className="linkbtn" onClick={() => void createNote()}>
            + New note
          </button>
        )}
      </div>
      {tab === "timeline" && <Timeline notes={notes} />}
      {tab === "stats" && <Statistics />}
      {tab === "browse" && (
        <div className="chips" role="group" aria-label="Categories">
          {CATEGORIES.map((name) => (
            <button
              key={name}
              type="button"
              className={category === name ? "chip active" : "chip"}
              onClick={() =>
                updateParams({ cat: category === name ? null : name, path: null })
              }
            >
              {name}
            </button>
          ))}
        </div>
      )}
      {tab === "browse" && (
        <div className="explore-columns">
          <aside className="explore-tree panel">
            <div className="explore-head">
              <h3>Archive</h3>
            </div>
            {tree ? (
              <FolderTree
                node={tree}
                selectedPath={selected}
                onSelect={(path) => updateParams({ path, cat: null })}
                onNoteContext={(path, at) =>
                  setMenu({ kind: "note", path, x: at.x, y: at.y })
                }
                onFolderContext={(path, at) =>
                  setMenu({ kind: "folder", path, x: at.x, y: at.y })
                }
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
                  onNotesChanged={onNotesChanged}
                  onRenamed={(newPath) => updateParams({ path: newPath })}
                  onNavigate={(target) => updateParams({ path: target, cat: null })}
                  onDeleted={() => updateParams({ path: null })}
                />
                <BacklinksPanel
                  backlinks={backlinks}
                  outgoing={outgoing}
                  related={related}
                />
              </>
            ) : category ? (
              <div className="cat-index">
                <h2>{category}</h2>
                {categoryNotes.length === 0 ? (
                  <p className="muted">
                    No notes in {category}/ yet — create one with “+ New note”,
                    e.g. {category}/
                    {category === "People" ? "Quynn" : "New note"}.md.
                  </p>
                ) : (
                  <ul>
                    {categoryNotes.map((note) => (
                      <li key={note.path}>
                        <button
                          type="button"
                          className="cat-item"
                          onClick={() => updateParams({ path: note.path })}
                        >
                          <span>{note.title}</span>
                          <span className="muted">
                            {mentions[note.path] ?? 0}{" "}
                            {(mentions[note.path] ?? 0) === 1
                              ? "mention"
                              : "mentions"}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : (
              <div className="pane muted">
                Pick a note, a category, or create a new one.
              </div>
            )}
          </main>
        </div>
      )}
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={
            menu.kind === "note"
              ? ([
                  {
                    label: "Open",
                    onClick: () => updateParams({ path: menu.path, cat: null }),
                  },
                  { label: "Rename…", onClick: () => void renameFrom(menu.path) },
                  {
                    label: "Duplicate",
                    onClick: () => void duplicateNote(menu.path),
                  },
                  {
                    label: "Delete",
                    onClick: () => void deleteFrom(menu.path),
                    danger: true,
                  },
                ] satisfies MenuItem[])
              : ([
                  {
                    label: "New note here…",
                    onClick: () => void createNoteIn(menu.path),
                  },
                ] satisfies MenuItem[])
          }
        />
      )}
    </div>
  );
}
