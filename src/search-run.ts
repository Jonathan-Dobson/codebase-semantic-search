/**
 * One search, shared by the HTTP server and the MCP server: scope, ignore,
 * score filters, status labels and ranking. Each server validates its own
 * input and renders the result.
 *
 * Scope (`code` | `docs` | `both`) splits the index into code and docs, where
 * docs are the paths in `docsPaths` (falling back to `searchIgnore`). `both`
 * runs two searches and returns two separately ranked sections, so docs can't
 * crowd code out and code can't hide the doc that answers the question. A
 * request without `scope` or `ignore` uses `defaultScope` when the project
 * sets one; otherwise it behaves as before scope existed (`searchIgnore`).
 */
import { embedQuery } from './embedder.js';
import { searchChunks, verifyCollectionModel, type SearchResult } from './milvus.js';
import { CONFIG } from './config.js';
import { putClip } from './clip-store.js';
import { resolveIgnore, describeIgnore, patternToMatchExpr, type ResolvedIgnore } from './ignore.js';
import { StatusResolver, resolveStatusRules, statusLabel, type FileStatus } from './status.js';
import { renderSearchMarkdown, DETAILS, type Detail, type MarkdownHit } from './render-search.js';
import { scoreBandsFor } from './model.js';

export const DEFAULT_MIN_SCORE_DIFF = 0.1;
export const SCOPES = ['code', 'docs', 'both'] as const;
export type Scope = (typeof SCOPES)[number];
export const STATUS_FILTERS = ['any', 'current'] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number];
/** The docs section of `both` holds at most this many hits. */
export const DOCS_SECTION_MAX = 10;

export interface RunSearchInput {
  query: string;
  topK: number;
  module?: string;
  language?: string;
  chunkType?: string;
  minScore?: number;
  minScoreDiff?: number;
  ignore?: string[];
  scope?: Scope;
  status?: StatusFilter;
}

export interface RunHit extends SearchResult {
  id: number;
  section: 'code' | 'docs' | 'all';
  /** Score used for ordering: `score` times the status penalty. */
  rankScore: number;
  status: FileStatus;
}

export interface RunSection {
  name: 'code' | 'docs' | 'all';
  hits: RunHit[];
  candidates: number;
  maxScore?: number;
  appliedThreshold?: number;
}

export interface RunSearchOutput {
  scope?: Scope;
  scopeSource?: 'request' | 'config';
  ignored: ResolvedIgnore;
  docsPaths: string[];
  status: StatusFilter;
  minScore?: number;
  minScoreDiff?: number;
  sections: RunSection[];
}

let resolver: StatusResolver | undefined;
function statusResolver(): StatusResolver {
  resolver ??= new StatusResolver(CONFIG.workspaceRoot, resolveStatusRules(CONFIG.statusRules));
  return resolver;
}

/** The paths that count as docs: `docsPaths`, else `searchIgnore`. */
export function docsPathsOf(cfg: { docsPaths?: unknown; searchIgnore?: unknown }): string[] {
  const pick = (v: unknown): string[] =>
    (Array.isArray(v) ? v : []).filter((p): p is string => typeof p === 'string' && p.trim() !== '').map((p) => p.trim());
  const docs = pick(cfg.docsPaths);
  return docs.length ? docs : pick(cfg.searchIgnore);
}

/** A Milvus expression matching any of the patterns (for the docs section). */
export function buildOnlyExpr(patterns: readonly string[]): string | undefined {
  const usable = patterns.map((p) => p.trim()).filter(Boolean);
  if (!usable.length) return undefined;
  return usable.map((p) => patternToMatchExpr(p)).join(' or ');
}

/** Validate scope; undefined = not given. */
export function parseScope(v: unknown): { ok: true; scope?: Scope } | { ok: false; error: string } {
  if (v === undefined || v === null) return { ok: true };
  if (typeof v === 'string' && (SCOPES as readonly string[]).includes(v)) return { ok: true, scope: v as Scope };
  return { ok: false, error: `scope must be one of ${SCOPES.join(', ')}` };
}

/** Validate the markdown detail level; undefined = hybrid. */
export function parseDetail(v: unknown): { ok: true; detail: Detail } | { ok: false; error: string } {
  if (v === undefined || v === null) return { ok: true, detail: 'hybrid' };
  if (typeof v === 'string' && (DETAILS as readonly string[]).includes(v)) return { ok: true, detail: v as Detail };
  return { ok: false, error: `detail must be one of ${DETAILS.join(', ')}` };
}

/** Validate the status filter; undefined = any. */
export function parseStatusFilter(v: unknown): { ok: true; status: StatusFilter } | { ok: false; error: string } {
  if (v === undefined || v === null) return { ok: true, status: 'any' };
  if (typeof v === 'string' && (STATUS_FILTERS as readonly string[]).includes(v)) return { ok: true, status: v as StatusFilter };
  return { ok: false, error: `status must be one of ${STATUS_FILTERS.join(', ')}` };
}

/** Which scope applies, or none (legacy ignore behaviour). Throws on scope + ignore. */
export function effectiveScope(
  scope: Scope | undefined,
  ignore: string[] | undefined,
  defaultScope: unknown,
): { scope?: Scope; source?: 'request' | 'config' } {
  if (scope && ignore !== undefined) {
    throw new ScopeError('scope and ignore cannot be used together: scope already decides which paths are searched');
  }
  if (scope) return { scope, source: 'request' };
  if (ignore !== undefined) return {};
  if (typeof defaultScope === 'string' && (SCOPES as readonly string[]).includes(defaultScope)) {
    return { scope: defaultScope as Scope, source: 'config' };
  }
  return {};
}

export class ScopeError extends Error {}

/**
 * Score filter, status labels, status filter and ranking for one section.
 * Filtering uses the raw score, so the penalty reorders but never hides.
 */
export function finishSection(
  name: RunSection['name'],
  raw: SearchResult[],
  opts: { minScore?: number; minScoreDiff?: number; status: StatusFilter; penalty: number; limit: number },
  statusOf: (filePath: string) => FileStatus,
): Omit<RunSection, 'hits'> & { hits: Omit<RunHit, 'id'>[] } {
  let kept = raw;
  let maxScore: number | undefined;
  let appliedThreshold: number | undefined;
  if (opts.minScore !== undefined) {
    appliedThreshold = opts.minScore;
    kept = raw.filter((r) => r.score >= opts.minScore!);
  } else if (raw.length) {
    maxScore = raw.reduce((m, r) => Math.max(m, r.score), 0);
    appliedThreshold = Math.max(0, maxScore - (opts.minScoreDiff ?? DEFAULT_MIN_SCORE_DIFF));
    kept = raw.filter((r) => r.score >= appliedThreshold!);
  }
  const hits = kept
    .map((r) => {
      const status = statusOf(r.filePath);
      const rankScore = status.status === 'current' ? r.score : r.score * opts.penalty;
      return { ...r, section: name, status, rankScore };
    })
    .filter((h) => opts.status === 'any' || h.status.status === 'current')
    .sort((a, b) => b.rankScore - a.rankScore)
    .slice(0, opts.limit);
  return { name, hits, candidates: raw.length, maxScore, appliedThreshold };
}

export async function runSearch(input: RunSearchInput): Promise<RunSearchOutput> {
  const { scope, source } = effectiveScope(input.scope, input.ignore, CONFIG.defaultScope);
  const docsPaths = docsPathsOf(CONFIG);
  const rules = statusResolver().rules;
  const statusFilter = input.status ?? 'any';
  const base = { module: input.module, language: input.language, chunkType: input.chunkType };
  // Refuse rather than return junk if the collection was built with another model or prefixes.
  await verifyCollectionModel();
  const embedding = await embedQuery(input.query);
  const statusOf = (p: string) => statusResolver().get(p);
  const finishOpts = (limit: number) => ({
    minScore: input.minScore,
    minScoreDiff: input.minScoreDiff,
    status: statusFilter,
    penalty: rules.penalty,
    limit,
  });

  const runs: { name: RunSection['name']; filters: Parameters<typeof searchChunks>[2]; limit: number }[] = [];
  let ignored: ResolvedIgnore;
  if (!scope) {
    ignored = resolveIgnore(input.ignore, CONFIG.searchIgnore);
    runs.push({ name: 'all', filters: { ...base, ignore: ignored.patterns }, limit: input.topK });
  } else {
    ignored = { patterns: [], source: 'none' };
    if (scope !== 'docs') runs.push({ name: 'code', filters: { ...base, ignore: docsPaths }, limit: input.topK });
    if (scope !== 'code') {
      const limit = scope === 'both' ? Math.min(input.topK, DOCS_SECTION_MAX) : input.topK;
      runs.push({ name: 'docs', filters: { ...base, only: buildOnlyExpr(docsPaths) }, limit });
    }
  }

  // A status filter drops hits after the vector search; ask for a few more so
  // `current` still fills the section.
  const fetchK = (limit: number) => (statusFilter === 'current' ? Math.min(100, limit * 2) : limit);
  const sections: RunSection[] = [];
  for (const run of runs) {
    const raw = await searchChunks(embedding, fetchK(run.limit), run.filters);
    const done = finishSection(run.name, raw, finishOpts(run.limit), statusOf);
    sections.push({
      ...done,
      hits: done.hits.map((h) => ({ ...h, id: putClip(h.filePath, h.startLine, h.endLine) })),
    });
  }

  return {
    scope,
    scopeSource: source,
    ignored,
    docsPaths,
    status: statusFilter,
    minScore: input.minScore,
    minScoreDiff: input.minScore === undefined ? (input.minScoreDiff ?? DEFAULT_MIN_SCORE_DIFF) : undefined,
    sections,
  };
}

/** The result as one markdown document or a JSON payload; both servers use it. */
export function presentSearch(
  out: RunSearchOutput,
  opts: {
    query: string;
    topK: number;
    format: 'markdown' | 'json';
    include: Set<string>;
    clipStoreSize: number;
    /** Markdown only; JSON always carries every hit's content. Default hybrid. */
    detail?: Detail;
  },
): { markdown: string } | { json: Record<string, unknown> } {
  const hits = out.sections.flatMap((s) => s.hits);
  const scopeLine = out.scope
    ? `scope: ${out.scope}${out.scopeSource === 'config' ? ' (project default)' : ''}`
    : undefined;
  if (opts.format === 'markdown') {
    const mdHits: MarkdownHit[] = hits.map((h) => ({
      id: h.id,
      filePath: h.filePath,
      symbolName: h.symbolName,
      score: Number(h.score.toFixed(4)),
      rankScore: Number(h.rankScore.toFixed(4)),
      startLine: h.startLine,
      endLine: h.endLine,
      content: h.content,
      language: h.language,
      chunkType: opts.include.has('chunkType') ? h.chunkType : undefined,
      module: opts.include.has('module') ? h.module : undefined,
      section: out.scope === 'both' ? h.section : undefined,
      label: statusLabel(h.status),
    }));
    return {
      markdown: renderSearchMarkdown({
        query: opts.query,
        count: mdHits.length,
        topK: opts.topK,
        minScore: out.minScore,
        minScoreDiff: out.minScoreDiff,
        includedFields: opts.include.size ? Array.from(opts.include) : undefined,
        ignored: describeIgnore(out.ignored),
        scope: scopeLine,
        statusFilter: out.status === 'current' ? 'status: current (outdated hits left out)' : undefined,
        clipStoreSize: opts.clipStoreSize,
        hits: mdHits,
        detail: opts.detail ?? 'hybrid',
        // runSearch has checked the collection was built with this model.
        bands: scoreBandsFor(CONFIG.embeddingModel, CONFIG.scoreBands),
      }),
    };
  }
  const results = hits.map((h) => {
    const r: Record<string, unknown> = {
      id: h.id,
      filePath: h.filePath,
      symbolName: h.symbolName || null,
      score: Number(h.score.toFixed(4)),
      startLine: h.startLine,
      endLine: h.endLine,
      content: h.content,
      status: h.status.status,
    };
    if (h.rankScore !== h.score) r.rankScore = Number(h.rankScore.toFixed(4));
    if (h.status.supersededBy) r.supersededBy = h.status.supersededBy;
    if (h.status.statusDate) r.statusDate = h.status.statusDate;
    if (h.section !== 'all') r.section = h.section;
    if (opts.include.has('chunkType')) r.chunkType = h.chunkType;
    if (opts.include.has('module')) r.module = h.module;
    if (opts.include.has('language')) r.language = h.language;
    return r;
  });
  const data: Record<string, unknown> = {
    query: opts.query,
    results,
    count: results.length,
    topK: opts.topK,
    clipStoreSize: opts.clipStoreSize,
  };
  const candidates = out.sections.reduce((n, s) => n + s.candidates, 0);
  if (out.minScore !== undefined) {
    data.minScore = out.minScore;
  } else {
    data.minScoreDiff = out.minScoreDiff;
    // One section: the same fields as before scope existed.
    if (out.sections.length === 1) {
      data.appliedThreshold = out.sections[0].appliedThreshold;
      data.maxScore = out.sections[0].maxScore;
    }
  }
  data.candidatesBeforeFilter = candidates;
  if (out.scope) {
    data.scope = out.scope;
    data.scopeSource = out.scopeSource;
    data.docsPaths = out.docsPaths;
    data.sections = out.sections.map((s) => ({
      name: s.name,
      count: s.hits.length,
      candidates: s.candidates,
      appliedThreshold: s.appliedThreshold,
      maxScore: s.maxScore,
    }));
  }
  if (out.status !== 'any') data.status = out.status;
  if (opts.include.size) data.includedFields = Array.from(opts.include);
  if (out.ignored.patterns.length) {
    data.ignored = out.ignored.patterns;
    data.ignoreSource = out.ignored.source;
  }
  return { json: data };
}
