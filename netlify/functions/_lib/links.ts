/**
 * Wikilinks, backlinks, related notes and renames — a TypeScript port of the
 * link-graph half of backend/chronicle/archive.py (spec §4.5).
 *
 * Resolution order is identical: exact path, alias, then unique bare name.
 * Bare names matching several notes stay unresolved (broken) rather than
 * silently linking to the wrong note.
 */
import { NoteExistsError, type NoteRow, type Store } from "./store.ts";
import { MdError, WIKILINK_RE, noteTitle, parseNote, stem } from "./notes.ts";

export interface LinkIndex {
  byPath: Set<string>;
  byName: Map<string, string[]>;
  byAlias: Map<string, string>;
}

export function normTarget(target: string): string {
  let norm = target.trim().replace(/\\/g, "/");
  if (norm.toLowerCase().endsWith(".md")) {
    norm = norm.slice(0, -3);
  }
  return norm;
}

function aliasesOf(content: string): string[] {
  const { meta } = parseNote(content);
  const value = meta.aliases;
  if (value === undefined) return [];
  if (Array.isArray(value)) return value.map((item) => String(item));
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

export function buildIndex(rows: NoteRow[]): LinkIndex {
  const byPath = new Set<string>();
  const byName = new Map<string, string[]>();
  const byAlias = new Map<string, string>();
  for (const row of rows) {
    const norm = normTarget(row.path);
    byPath.add(norm);
    const name = norm.split("/").pop() ?? norm;
    byName.set(name, [...(byName.get(name) ?? []), norm]);
    for (const alias of aliasesOf(row.content)) {
      if (!byAlias.has(alias)) byAlias.set(alias, norm);
    }
  }
  return { byPath, byName, byAlias };
}

export function resolve(target: string, index: LinkIndex): string | null {
  const norm = normTarget(target);
  if (index.byPath.has(norm)) return norm;
  if (index.byAlias.has(norm)) return index.byAlias.get(norm)!;
  const matches = index.byName.get(norm.split("/").pop() ?? norm) ?? [];
  if (matches.length === 1) return matches[0];
  return null;
}

export function wikilinks(text: string): RegExpMatchArray[] {
  return [...text.matchAll(WIKILINK_RE)];
}

/** Context snippet around a link occurrence (±48 chars), as in archive.py. */
export function snippet(text: string, start: number, end: number): string {
  const lo = Math.max(0, start - 48);
  const hi = Math.min(text.length, end + 48);
  const fragment = text.slice(lo, hi).replace(/\n/g, " ");
  const prefix = lo > 0 ? "…" : "";
  const suffix = hi < text.length ? "…" : "";
  return `${prefix}${fragment}${suffix}`.trim();
}

export interface Backlink {
  path: string;
  title: string;
  contexts: string[];
}

export async function backlinks(
  store: Store,
  rel: string,
): Promise<Backlink[]> {
  const rows = await store.list();
  const index = buildIndex(rows);
  const target = normTarget(rel);
  const results: Backlink[] = [];
  for (const row of rows) {
    if (normTarget(row.path) === target) continue;
    const { meta, body } = parseNote(row.content);
    const contexts: string[] = [];
    for (const match of wikilinks(row.content)) {
      if (resolve(match[1], index) === target) {
        contexts.push(snippet(row.content, match.index ?? 0, (match.index ?? 0) + match[0].length));
      }
    }
    if (contexts.length > 0) {
      results.push({
        path: row.path,
        title: noteTitle(row.path, meta, body),
        contexts: contexts.slice(0, 3),
      });
    }
  }
  return results;
}

export async function brokenLinks(store: Store): Promise<
  Array<{ source: string; target: string }>
> {
  const rows = await store.list();
  const index = buildIndex(rows);
  const broken: Array<{ source: string; target: string }> = [];
  for (const row of rows) {
    for (const match of wikilinks(row.content)) {
      if (resolve(match[1], index) === null) {
        broken.push({ source: row.path, target: match[1].trim() });
      }
    }
  }
  return broken;
}

export interface OutgoingLink {
  path: string;
  title: string;
}

export async function outgoingLinks(
  store: Store,
  rel: string,
): Promise<OutgoingLink[]> {
  const rows = await store.list();
  const index = buildIndex(rows);
  const source = normTarget(rel);
  const row = rows.find((candidate) => candidate.path === rel);
  if (!row) return [];
  const seen = new Set<string>();
  const results: OutgoingLink[] = [];
  for (const match of wikilinks(row.content)) {
    const resolved = resolve(match[1], index);
    if (resolved === null || resolved === source || seen.has(resolved)) {
      continue;
    }
    seen.add(resolved);
    results.push(linkSummary(rows, resolved));
  }
  return results;
}

function linkSummary(rows: NoteRow[], resolved: string): OutgoingLink {
  const row = rows.find((candidate) => candidate.path === `${resolved}.md`);
  if (row) {
    const { meta, body } = parseNote(row.content);
    return { path: row.path, title: noteTitle(row.path, meta, body) };
  }
  return { path: `${resolved}.md`, title: resolved.split("/").pop() ?? resolved };
}

export interface RelatedNote {
  path: string;
  title: string;
  shared: number;
}

export async function relatedNotes(
  store: Store,
  rel: string,
  limit = 10,
): Promise<RelatedNote[]> {
  const rows = await store.list();
  const index = buildIndex(rows);
  const mapping = new Map<string, Set<string>>();
  for (const row of rows) {
    const targets = new Set<string>();
    const source = normTarget(row.path);
    for (const match of wikilinks(row.content)) {
      const resolved = resolve(match[1], index);
      if (resolved !== null && resolved !== source) targets.add(resolved);
    }
    mapping.set(source, targets);
  }
  const source = normTarget(rel);
  const targets = mapping.get(source) ?? new Set<string>();
  const results: RelatedNote[] = [];
  for (const [other, otherTargets] of mapping) {
    if (other === source) continue;
    let shared = 0;
    for (const target of otherTargets) if (targets.has(target)) shared += 1;
    if (shared > 0) {
      const summary = linkSummary(rows, other);
      results.push({ ...summary, shared });
    }
  }
  results.sort((a, b) => (a.shared !== b.shared ? b.shared - a.shared : (a.path < b.path ? -1 : 1)));
  return results.slice(0, limit);
}

// ---------------------------------------------------------------------------
// Renames (spec §4.5): move the note, then rewrite links across the archive
// so they keep resolving — exactly the archive.py algorithm, including the
// bare-name rewrite only when the new name stays unique.

export async function renameNote(
  store: Store,
  oldRel: string,
  newRel: string,
): Promise<{ path: string; notes_with_updated_links: number }> {
  const oldRow = await store.get(oldRel);
  if (!oldRow) throw new MdError(404, `note not found: ${oldRel}`);
  if (await store.get(newRel)) {
    throw new MdError(409, `destination already exists: ${newRel}`);
  }
  await store.rename(oldRel, newRel);
  const rows = await store.list();
  const oldTarget = normTarget(oldRel);
  const newTarget = normTarget(newRel);
  const oldName = oldTarget.split("/").pop() ?? oldTarget;
  const newName = newTarget.split("/").pop() ?? newTarget;

  const nameCounts = new Map<string, number>();
  for (const row of rows) {
    const key = stem(row.path);
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }
  const bareLinksSafe = (nameCounts.get(newName) ?? 0) === 1;

  let changedNotes = 0;
  for (const row of rows) {
    let touched = false;
    const rewritten = row.content.replace(
      WIKILINK_RE,
      (full, target: string, alias?: string) => {
        const norm = normTarget(target);
        if (norm === oldTarget) {
          touched = true;
          return `[[${newTarget}${alias ? `|${alias}` : ""}]]`;
        }
        if (bareLinksSafe && norm === oldName) {
          touched = true;
          return `[[${newName}${alias ? `|${alias}` : ""}]]`;
        }
        return full;
      },
    );
    if (touched) {
      await store.put(row.path, rewritten);
      changedNotes += 1;
    }
  }
  return { path: newRel, notes_with_updated_links: changedNotes };
}

export { NoteExistsError };
