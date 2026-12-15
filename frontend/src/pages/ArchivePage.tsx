import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api";
import type { BrokenLink, NoteInfo } from "../types";

interface ArchivePageProps {
  notes: NoteInfo[];
  onNotesChanged: () => void;
}

/**
 * Archive overview (spec §5.2): counts, inbox items, retrospective
 * memories (§4.3) and broken wikilinks with one-click note creation.
 */
export default function ArchivePage({ notes, onNotesChanged }: ArchivePageProps) {
  const [broken, setBroken] = useState<BrokenLink[] | null>(null);
  const [fixError, setFixError] = useState<string | null>(null);

  const loadBroken = () => {
    api
      .brokenLinks()
      .then(setBroken)
      .catch(() => setBroken(null));
  };

  useEffect(loadBroken, [notes]);

  /** Create the missing destination note for a broken wikilink (spec §4.5). */
  const createMissing = async (target: string) => {
    const clean = target.replace(/\.md$/, "").trim();
    if (!clean) return;
    const path = clean.includes("/") ? `${clean}.md` : `Inbox/${clean}.md`;
    try {
      await api.createNote(path);
      onNotesChanged();
      loadBroken();
      setFixError(null);
    } catch (err) {
      setFixError((err as Error).message);
    }
  };

  const inbox = notes.filter((note) => note.path.startsWith("Inbox/"));
  const retrospective = notes.filter(
    (note) => note.type === "retrospective",
  );
  const daily = notes.filter((note) => note.type === "daily");
  const firstDate = daily
    .map((note) => note.date)
    .filter(Boolean)
    .sort()[0];

  return (
    <div className="archive pane">
      <h2>Archive</h2>
      <div className="stats">
        <div>
          <strong>{notes.length}</strong>
          <span>notes</span>
        </div>
        <div>
          <strong>{daily.length}</strong>
          <span>daily entries</span>
        </div>
        <div>
          <strong>{retrospective.length}</strong>
          <span>retrospective memories</span>
        </div>
        <div>
          <strong>{firstDate ?? "—"}</strong>
          <span>earliest entry</span>
        </div>
      </div>
      <h3>Inbox</h3>
      <ul>
        {inbox.map((note) => (
          <li key={note.path}>
            <Link to={`/note?path=${encodeURIComponent(note.path)}`}>
              {note.title}
            </Link>
          </li>
        ))}
      </ul>
      <h3>Retrospective memories</h3>
      {retrospective.length === 0 ? (
        <p className="muted">
          Memories with unknown or approximate dates will appear here. Record
          them as notes of type <code>retrospective</code> — for example under
          Inbox, with <code>event_date: null</code> and{" "}
          <code>date_precision: unknown</code> in the frontmatter. They are
          never forced into the chronological diary.
        </p>
      ) : (
        <ul>
          {retrospective.map((note) => (
            <li key={note.path}>
              <Link to={`/note?path=${encodeURIComponent(note.path)}`}>
                {note.title}
              </Link>
            </li>
          ))}
        </ul>
      )}
      <h3>Broken links {broken ? `(${broken.length})` : ""}</h3>
      {fixError && <p className="error-text">{fixError}</p>}
      {broken === null ? (
        <p className="muted">Checking links…</p>
      ) : broken.length === 0 ? (
        <p className="muted">Every wikilink resolves. Nothing is broken.</p>
      ) : (
        <ul className="broken-list">
          {broken.map((link) => (
            <li key={`${link.source}|${link.target}`}>
              <Link to={`/note?path=${encodeURIComponent(link.source)}`}>
                {link.source}
              </Link>
              <span className="muted"> → {link.target} </span>
              <button
                type="button"
                className="linkbtn"
                onClick={() => void createMissing(link.target)}
              >
                Create note
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
