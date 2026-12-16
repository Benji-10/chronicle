/**
 * Archive statistics — a TypeScript port of archive.stats (spec §10 Phase 4):
 * totals, by-type counts, daily streaks, word count, most-linked notes.
 * Only *recorded* daily entries count, exactly like the Python implementation.
 */
import type { NoteRow, Store } from "./store.ts";
import { buildIndex, resolve, wikilinks } from "./links.ts";
import { defaultType, noteTitle, parseNote } from "./notes.ts";

export interface TopLinked {
  target: string;
  path: string;
  title: string;
  count: number;
}

export interface ArchiveStats {
  notes: number;
  by_type: Record<string, number>;
  daily_count: number;
  first_day: string | null;
  last_day: string | null;
  current_streak: number;
  longest_streak: number;
  words: number;
  top_linked: TopLinked[];
  mentions: Record<string, number>;
}

function dayMs(dayIso: string): number {
  return Date.parse(`${dayIso}T00:00:00Z`);
}

function isValidDay(dayIso: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(dayIso) && !Number.isNaN(dayMs(dayIso));
}

function currentStreak(days: Set<string>, todayIso: string): number {
  let cursor = dayMs(todayIso);
  if (!days.has(todayIso)) {
    cursor -= 86400000; // yesterday still counts: the day isn't over yet
  }
  let streak = 0;
  const cursorIso = () => new Date(cursor).toISOString().slice(0, 10);
  while (days.has(cursorIso())) {
    streak += 1;
    cursor -= 86400000;
  }
  return streak;
}

function longestStreak(sortedDays: string[]): number {
  let best = 0;
  let current = 0;
  let previous: string | null = null;
  for (const day of sortedDays) {
    current =
      previous !== null && dayMs(day) - dayMs(previous) === 86400000
        ? current + 1
        : 1;
    best = Math.max(best, current);
    previous = day;
  }
  return best;
}

export async function stats(
  store: Store,
  todayIso: string,
): Promise<ArchiveStats> {
  const rows: NoteRow[] = await store.list();
  const index = buildIndex(rows);
  const byType: Record<string, number> = {};
  const dailyDays = new Set<string>();
  const linkCounts = new Map<string, number>();
  let words = 0;

  for (const row of rows) {
    const { meta, body } = parseNote(row.content);
    const noteType = String(meta.type || defaultType(row.path));
    byType[noteType] = (byType[noteType] ?? 0) + 1;
    if (noteType === "daily") {
      const day = String(meta.date ?? "");
      if (isValidDay(day)) dailyDays.add(day);
    }
    words += body.split(/\s+/).filter((word) => word !== "").length;
    for (const match of wikilinks(row.content)) {
      const resolved = resolve(match[1], index);
      if (resolved !== null) {
        linkCounts.set(resolved, (linkCounts.get(resolved) ?? 0) + 1);
      }
    }
  }

  const sortedDays = [...dailyDays].sort();
  const existingPaths = new Set(rows.map((row) => row.path));
  const mentions: Record<string, number> = {};
  for (const [resolved, count] of linkCounts) {
    if (existingPaths.has(`${resolved}.md`)) {
      mentions[`${resolved}.md`] = count;
    }
  }
  const topLinked: TopLinked[] = [...linkCounts.entries()]
    .sort((a, b) => (a[1] !== b[1] ? b[1] - a[1] : (a[0] < b[0] ? -1 : 1)))
    .slice(0, 10)
    .map(([resolved, count]) => ({
      target: resolved,
      path: `${resolved}.md`,
      title: titleOf(rows, resolved),
      count,
    }));

  return {
    notes: rows.length,
    by_type: byType,
    daily_count: sortedDays.length,
    first_day: sortedDays[0] ?? null,
    last_day: sortedDays[sortedDays.length - 1] ?? null,
    current_streak: currentStreak(dailyDays, todayIso),
    longest_streak: longestStreak(sortedDays),
    words,
    top_linked: topLinked,
    mentions,
  };
}

function titleOf(rows: NoteRow[], resolved: string): string {
  const row = rows.find((candidate) => candidate.path === `${resolved}.md`);
  if (row) {
    const { meta, body } = parseNote(row.content);
    return noteTitle(row.path, meta, body);
  }
  return resolved.split("/").pop() ?? resolved;
}
