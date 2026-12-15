import { useMemo } from "react";
import { Link } from "react-router-dom";
import type { NoteInfo } from "../types";

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

interface TimelineProps {
  notes: NoteInfo[];
}

interface TimelineItem {
  note: NoteInfo;
  day: string;
}

function monthLabel(monthKey: string): string {
  const [year, month] = monthKey.split("-").map(Number);
  return `${MONTHS[month - 1]} ${year}`;
}

/**
 * Chronological archive browsing (spec §10 Phase 4): every note with a
 * parseable date, newest first, grouped by month. Daily notes link into the
 * journal; everything else opens in the standalone note view.
 */
export default function Timeline({ notes }: TimelineProps) {
  const groups = useMemo(() => {
    const items: TimelineItem[] = notes
      .map((note) => ({
        note,
        day: note.date || (note.created ? note.created.slice(0, 10) : ""),
      }))
      .filter(
        (item) => item.day && /^\d{4}-\d{2}-\d{2}$/.test(item.day),
      )
      .sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0));
    const byMonth = new Map<string, TimelineItem[]>();
    for (const item of items) {
      const key = item.day.slice(0, 7);
      const bucket = byMonth.get(key);
      if (bucket) {
        bucket.push(item);
      } else {
        byMonth.set(key, [item]);
      }
    }
    return Array.from(byMonth.entries());
  }, [notes]);

  if (groups.length === 0) {
    return (
      <div className="pane muted">
        Nothing on the timeline yet — dated notes and daily entries appear here.
      </div>
    );
  }

  return (
    <div className="timeline">
      {groups.map(([monthKey, items]) => (
        <section key={monthKey} className="timeline-month">
          <h3>{monthLabel(monthKey)}</h3>
          <ul>
            {items.map((item) => (
              <li key={item.note.path} className="timeline-item">
                <span className="timeline-date">{item.day.slice(5)}</span>
                {item.note.type === "daily" ? (
                  <Link to={`/?date=${item.day}`}>{item.note.title}</Link>
                ) : (
                  <Link
                    to={`/note?path=${encodeURIComponent(item.note.path)}`}
                  >
                    {item.note.title}
                  </Link>
                )}
                {item.note.type !== "daily" && (
                  <span className="muted"> {item.note.type}</span>
                )}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
