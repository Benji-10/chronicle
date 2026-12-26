export interface NoteInfo {
  path: string;
  title: string;
  type: string;
  date: string;
  created: string;
  updated: string;
  tags: string[];
  aliases: string[];
  /** ATX heading texts in order — powers the [[Note# autocomplete. */
  headings: string[];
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
  /**
   * Relevance: 0 on the substring baseline; once semantic search is
   * configured it is the reciprocal-rank-fusion score of the vector and
   * BM25 keyword sides.
   */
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

/** A note the chat answer cited, linkable back into the archive. */
export interface ChatCitation {
  n: number;
  path: string;
  title: string;
  snippet: string;
}

/** POST /api/ai/chat response. */
export interface ChatResponse {
  reply: string;
  citations: ChatCitation[];
  model: string | null;
}

/** One numbered source behind a research report — a note or a web page. */
export interface ResearchSource {
  n: number;
  kind: "note" | "web";
  title: string;
  /** Chronicle note path (notes only). */
  path?: string;
  /** External URL (web only). */
  url?: string;
  snippet: string;
}

/** Research phase shown while a job runs. */
export interface ResearchProgress {
  phase: "planning" | "notes" | "web" | "synthesis" | "complete" | string;
  detail: string;
  notes: { done: number; total: number };
  web: { done: number; total: number };
}

/** A durable research job (POST /api/research, stepped to completion). */
export interface ResearchJob {
  id: string;
  query: string;
  include_web: boolean;
  status: "queued" | "running" | "done" | "failed" | "cancelled";
  progress: ResearchProgress;
  plan: { note_queries: string[]; web_queries: string[] } | null;
  sources: ResearchSource[];
  report: string | null;
  error: string | null;
  created_at: string | null;
  updated_at: string | null;
}

/** GET /api/ai/status — which AI capabilities this backend has configured. */
export interface AiStatus {
  enabled: boolean;
  model: string | null;
  chat: boolean;
  research: boolean;
  embeddings: { enabled: boolean; model: string | null; dim: number };
  web_search: { enabled: boolean; provider: string };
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

/** One resolved link between two notes — the graph view's edge. */
export interface GraphEdge {
  source: string;
  target: string;
}

/** Node + edge payload behind the graph view (GET /api/graph). */
export interface GraphData {
  nodes: NoteInfo[];
  edges: GraphEdge[];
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
  top_linked: { target: string; path: string; title: string; count: number }[];
  mentions: Record<string, number>;
}

export interface MediaPhoto {
  path: string;
  external: boolean;
  filename: string;
  size: number;
  takenAt: string | null;
  takenDate: string | null;
  takenSource: string | null;
  width: number | null;
  height: number | null;
  make: string | null;
  model: string | null;
  latitude: number | null;
  longitude: number | null;
  caption: string | null;
  sha256: string;
  hasEmbedding: boolean;
  url: string;
  thumbUrl: string;
  exif?: Record<string, string | number>;
}

export interface MediaPhotoDetail extends MediaPhoto {
  notes: { path: string; title: string; embed: boolean }[];
}

export interface MediaStatus {
  total: number;
  external: number;
  embedded: number;
  earliest: string | null;
  latest: string | null;
  lastScan: string | null;
  embedder: { available: boolean; model: string | null };
}

export interface PhotoSearchResult {
  semantic: boolean;
  results: MediaPhoto[];
}

export interface TakeoutImportResult {
  imported: number;
  skippedDuplicates: number;
  missingMetadata: number;
  external: boolean;
  photos: MediaPhoto[];
  warning: string | null;
}
