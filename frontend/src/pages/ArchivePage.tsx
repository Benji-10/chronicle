import { Link } from "react-router-dom";
import type { NoteInfo } from "../types";

/**
 * Archive overview (spec §5.2): counts, inbox items and retrospective
 * memories — those recorded without known dates (spec §4.3).
 */
export default function ArchivePage({ notes }: { notes: NoteInfo[] }) {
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
    </div>
  );
}
