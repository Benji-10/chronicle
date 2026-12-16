export interface NoteInfo {
  path: string;
  title: string;
  type: string;
  date: string;
  created: string;
  updated: string;
  tags: string[];
  aliases: string[];
}

export interface Backlink {
  path: string;
  title: string;
  contexts: string[];
}

export interface NoteDetail {
  path: string;
  content: string;
  meta: Record<string, unknown>;
  title: string;
  backlinks: Backlink[];
}

export interface SearchHit {
  path: string;
  title: string;
  snippet: string;
  /** BM25 relevance score (0 for the substring baseline). */
  score: number;
}

/** One supporting record in a research answer (spec §6.4–6.5). */
export interface ResearchEntry {
  path: string;
  title: string;
  day: string | null;
  excerpt: string;
  score: number;
  cancelled: boolean;
}

export interface ResearchResult {
  query: string;
  mode: "aggregate" | "when-last" | "list";
  summary: string;
  counted: number;
  cancelledCount: number;
  mayBeIncomplete: boolean;
  disclaimer: string;
  dateFilter: { from: string; to: string; label: string } | null;
  entities: string[];
  entries: ResearchEntry[];
}

export interface TreeNode {
  name: string;
  path: string;
  children: Record<string, TreeNode>;
  notes: NoteInfo[];
}

export interface OutgoingLink {
  path: string;
  title: string;
}

export interface RelatedNote {
  path: string;
  title: string;
  shared: number;
}

export interface RelatedResult {
  outgoing: OutgoingLink[];
  related: RelatedNote[];
}

export interface BrokenLink {
  source: string;
  target: string;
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
  top_linked: { path: string; title: string; target: string; count: number }[];
  mentions: Record<string, number>;
}

export interface MediaPhoto {
  path: string;
  filename: string;
  thumbUrl: string;
  takenAt: string | null;
  takenSource: string | null;
  make: string | null;
  model: string | null;
  width: number | null;
  height: number | null;
  month: string;
  external: boolean;
  notes: { path: string; title: string }[];
}

export interface MediaPhotoDetail extends MediaPhoto {
  gps: { lat: number; lon: number } | null;
  similar: MediaPhoto[];
  sizeBytes: number;
}

export interface MediaStatus {
  total: number;
  embedded: number;
  embedder: { available: boolean; model: string | null; reason: string | null };
}

export interface PhotoSearchResult {
  semantic: boolean;
  results: MediaPhoto[];
}

export interface TakeoutImportResult {
  imported: number;
  skippedDuplicates: number;
  external: boolean;
  photos: { path: string }[];
  warning?: string;
}
