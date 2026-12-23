import { useCallback, useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import BacklinksPanel from "../components/BacklinksPanel";
import Calendar from "../components/Calendar";
import DayPhotos from "../components/DayPhotos";
import NoteView from "../components/NoteView";
import { api } from "../api";
import type { Backlink, NoteInfo } from "../types";

const FULL_MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const FULL_WEEKDAYS = [
  "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday",
];

interface JournalProps {
  notes: NoteInfo[];
  theme: "light" | "dark";
  onNotesChanged?: () => void;
}

function todayIso(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function shiftIso(iso: string, days: number): string {
  const [year, month, day] = iso.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days))
    .toISOString()
    .slice(0, 10);
}

function dailyPath(iso: string): string {
  return `Daily/${iso.slice(0, 4)}/${iso.slice(5, 7)}/${iso}.md`;
}

function formatHeading(iso: string): string {
  const [year, month, day] = iso.split("-").map(Number);
  const weekday = FULL_WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
  return `${weekday}, ${day} ${FULL_MONTHS[month - 1]} ${year}`;
}

/** The daily journal: calendar, date navigation, today's entry, backlinks. */
export default function Journal({ notes, theme, onNotesChanged }: JournalProps) {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const dateIso = params.get("date") ?? todayIso();
  const [backlinks, setBacklinks] = useState<Backlink[]>([]);
  // On phones the calendar is collapsed by default to give the editor room;
  // it is always visible on desktop (CSS controls visibility).
  const [calendarOpen, setCalendarOpen] = useState(false);
  const loadDaily = useCallback(() => api.daily(dateIso), [dateIso]);

  const noteDates = useMemo(
    () =>
      new Set(
        notes
          .filter((note) => note.type === "daily" && note.date)
          .map((note) => note.date),
      ),
    [notes],
  );

  const pick = (iso: string) => {
    setParams(iso === todayIso() ? {} : { date: iso });
  };

  return (
    <div className="journal">
      <aside className={calendarOpen ? "journal-side calendar-open" : "journal-side"}>
        <Calendar selected={dateIso} noteDates={noteDates} onPick={pick} />
      </aside>
      <main className="journal-main">
        <header className="date-nav">
          <div className="date-buttons">
            <button
              type="button"
              className="calendar-toggle"
              aria-expanded={calendarOpen}
              onClick={() => setCalendarOpen((open) => !open)}
            >
              {calendarOpen ? "Hide calendar" : "Calendar"}
            </button>
            <button
              type="button"
              onClick={() => pick(shiftIso(dateIso, -1))}
              aria-label="Previous day"
            >
              ‹
            </button>
            <button type="button" className="today" onClick={() => pick(todayIso())}>
              Today
            </button>
            <button
              type="button"
              onClick={() => pick(shiftIso(dateIso, 1))}
              aria-label="Next day"
            >
              ›
            </button>
          </div>
          <h2>{formatHeading(dateIso)}</h2>
        </header>
        <DayPhotos dateIso={dateIso} />
        <NoteView
          key={dateIso}
          path={dailyPath(dateIso)}
          load={loadDaily}
          notes={notes}
          theme={theme}
          onBacklinks={setBacklinks}
          onNotesChanged={onNotesChanged}
          onNavigate={(path) =>
            navigate(`/note?path=${encodeURIComponent(path)}`)
          }
          allowRename={false}
        />
      </main>
      <aside className="journal-links">
        <BacklinksPanel backlinks={backlinks} />
      </aside>
    </div>
  );
}
