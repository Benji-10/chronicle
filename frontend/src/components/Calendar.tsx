import { useState } from "react";

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

interface CalendarProps {
  /** Selected date, YYYY-MM-DD. */
  selected: string;
  /** Dates that already have a daily note. */
  noteDates: Set<string>;
  onPick: (dateIso: string) => void;
}

function toIso(year: number, month: number, day: number): string {
  return `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Month calendar with markers on days that have entries (spec §5.3). */
export default function Calendar({ selected, noteDates, onPick }: CalendarProps) {
  const [cursor, setCursor] = useState(() => {
    const [year, month] = selected.split("-").map(Number);
    return { year, month: month - 1 };
  });

  const first = new Date(Date.UTC(cursor.year, cursor.month, 1));
  const startOffset = (first.getUTCDay() + 6) % 7; // Monday-first
  const daysInMonth = new Date(Date.UTC(cursor.year, cursor.month + 1, 0)).getUTCDate();
  const cells: (number | null)[] = [
    ...Array.from({ length: startOffset }, () => null),
    ...Array.from({ length: daysInMonth }, (_, index) => index + 1),
  ];
  while (cells.length % 7 !== 0) cells.push(null);

  const shift = (delta: number) => {
    setCursor((current) => {
      const month = current.month + delta;
      return {
        year: current.year + Math.floor(month / 12),
        month: ((month % 12) + 12) % 12,
      };
    });
  };

  const isSelectedMonth =
    cursor.year === Number(selected.split("-")[0]) &&
    cursor.month === Number(selected.split("-")[1]) - 1;

  return (
    <section className="calendar">
      <header>
        <button type="button" onClick={() => shift(-1)} aria-label="Previous month">
          ‹
        </button>
        <span>
          {MONTHS[cursor.month]} {cursor.year}
        </span>
        <button type="button" onClick={() => shift(1)} aria-label="Next month">
          ›
        </button>
      </header>
      <div className="grid">
        {WEEKDAYS.map((day) => (
          <span key={day} className="weekday">
            {day}
          </span>
        ))}
        {cells.map((day, index) => {
          if (day === null) return <span key={`empty-${index}`} />;
          const iso = toIso(cursor.year, cursor.month, day);
          const classes = ["day"];
          if (noteDates.has(iso)) classes.push("has-note");
          if (isSelectedMonth && iso === selected) classes.push("selected");
          return (
            <button
              key={iso}
              type="button"
              className={classes.join(" ")}
              onClick={() => onPick(iso)}
            >
              {day}
            </button>
          );
        })}
      </div>
    </section>
  );
}
