/**
 * Markdown renderer for /search and `codebase_semantic_search` results.
 *
 * Produces a single document with:
 *   - a "# Search: ..." title and one-line summary
 *   - per-hit code fence (language hint from the chunker) followed by a
 *     metadata caption line
 *   - '---' separators between hits
 *
 * The caption uses plain text (no backticks) per design call — keeps the
 * line visually subordinate to the code fence above it.
 *
 * Shared between the HTTP server (src/search-server.ts) and the MCP server
 * (src/mcp-server.ts) so both renderers stay in lockstep.
 *
 * Detail (`hybrid`, the default, `full` or `brief`). `full` shows every hit's
 * whole chunk; `brief` shows every hit as one line, for a task that only needs
 * to know where things are. `hybrid` shows in full only the hits worth reading: in each section
 * the first FULL_PER_SECTION current hits that are not noise, and any other
 * current hit in the strong band, each cut to MAX_FULL_LINES lines. Every other
 * hit (outdated, noise, or further down) is one line, with the id to fetch it
 * by. A full chunk of a long, weak or archived hit could cost more than the
 * best hits together; the one line keeps it findable without paying for it.
 */
import type { ScoreBands } from './model.js';

export const DETAILS = ['hybrid', 'full', 'brief'] as const;
export type Detail = (typeof DETAILS)[number];
/** In `hybrid`, how many hits per section are shown in full (outdated and noise ones aside). */
export const FULL_PER_SECTION = 3;
/** In `hybrid`, a full hit's chunk is cut after this many lines. */
export const MAX_FULL_LINES = 30;

export interface MarkdownHit {
  id: number;
  filePath: string;
  symbolName: string | null;
  score: number;
  startLine: number;
  endLine: number;
  content: string;
  language?: string;
  chunkType?: string;
  module?: string;
  /** Section heading this hit belongs under (scoped searches). */
  section?: string;
  /** statusLabel() for an outdated hit, shown above it. */
  label?: string;
  /** Ordering score when the status penalty changed it. */
  rankScore?: number;
}

export interface MarkdownArgs {
  query: string;
  count: number;
  topK: number;
  minScore?: number;
  minScoreDiff?: number;
  includedFields?: string[];
  /** describeIgnore()'s line, when patterns were ignored. */
  ignored?: string;
  /** e.g. "scope: both (project default)". */
  scope?: string;
  /** e.g. "status: current". */
  statusFilter?: string;
  clipStoreSize: number;
  hits: MarkdownHit[];
  /** Default `full`, the output before `detail` existed. */
  detail?: Detail;
  /** The collection's score bands; `hybrid` uses them to pick and mark hits. */
  bands?: ScoreBands;
}

/** A code fence longer than any run of backticks in the content, so it can't be closed early. */
export function fenceFor(content: string): string {
  const longest = Math.max(0, ...(content.match(/`+/g) ?? []).map((r) => r.length));
  return '`'.repeat(Math.max(3, longest + 1));
}

/** Which hits `hybrid` shows in full: indexes into `hits`. */
export function fullHitIndexes(hits: MarkdownHit[], bands?: ScoreBands): Set<number> {
  const full = new Set<number>();
  const perSection = new Map<string, number>();
  hits.forEach((h, i) => {
    if (h.label) return;
    if (bands && h.score < bands.check) return;
    const key = h.section ?? '';
    const n = perSection.get(key) ?? 0;
    if (n < FULL_PER_SECTION || (bands && h.score >= bands.strong)) {
      full.add(i);
      perSection.set(key, n + 1);
    }
  });
  return full;
}

function caption(h: MarkdownHit): string[] {
  const cap: string[] = [];
  cap.push(`${h.filePath}:${h.startLine}-${h.endLine}`);
  if (h.symbolName) cap.push(h.symbolName);
  cap.push(`score: ${h.score}`);
  if (h.rankScore !== undefined && h.rankScore !== h.score) cap.push(`rank score: ${h.rankScore}`);
  if (h.chunkType) cap.push(`chunkType: ${h.chunkType}`);
  if (h.module) cap.push(`module: ${h.module}`);
  return cap;
}

export function renderSearchMarkdown(args: MarkdownArgs): string {
  const out: string[] = [];
  out.push(`# Search: "${args.query}"`);
  out.push('');

  const summary: string[] = [];
  summary.push(`${args.count} ${args.count === 1 ? 'result' : 'results'}`);
  summary.push(`top_k: ${args.topK}`);
  if (args.minScore !== undefined) summary.push(`min_score: ${args.minScore}`);
  if (args.minScoreDiff !== undefined) summary.push(`min_score_diff: ${args.minScoreDiff}`);
  if (args.includedFields && args.includedFields.length > 0) {
    summary.push(`included: ${args.includedFields.join(', ')}`);
  }
  if (args.ignored) summary.push(args.ignored);
  if (args.scope) summary.push(args.scope);
  if (args.statusFilter) summary.push(args.statusFilter);
  if (args.detail === 'hybrid' && args.count > 0) {
    summary.push(`detail: hybrid (${fullHitIndexes(args.hits, args.bands).size} in full)`);
  } else if (args.detail === 'brief') {
    summary.push('detail: brief');
  }
  summary.push(`clip store: ${args.clipStoreSize}`);
  out.push(summary.join(' • '));
  out.push('');

  if (args.count === 0) {
    return out.join('\n');
  }

  const detail = args.detail ?? 'full';
  const full =
    detail === 'full' ? new Set(args.hits.map((_, i) => i))
    : detail === 'brief' ? new Set<number>()
    : fullHitIndexes(args.hits, args.bands);
  const sectionCounts = new Map<string, number>();
  for (const h of args.hits) if (h.section) sectionCounts.set(h.section, (sectionCounts.get(h.section) ?? 0) + 1);

  // Sections in the order they arrive; within each, full hits first, then the one-liners.
  const sections: { name?: string; idx: number[] }[] = [];
  args.hits.forEach((h, i) => {
    const last = sections[sections.length - 1];
    if (last && last.name === h.section) last.idx.push(i);
    else sections.push({ name: h.section, idx: [i] });
  });

  for (const sec of sections) {
    if (sec.name) {
      const title = sec.name.charAt(0).toUpperCase() + sec.name.slice(1);
      out.push(`## ${title} (${sectionCounts.get(sec.name)})`);
      out.push('');
    }
    const brief: number[] = [];
    for (const i of sec.idx) {
      if (!full.has(i)) {
        brief.push(i);
        continue;
      }
      const h = args.hits[i];
      out.push('---');
      out.push('');
      if (h.label) {
        out.push(h.label);
        out.push('');
      }

      // Sanitize the language hint for the code fence — only alphanumerics,
      // `+`, `#`, `-` are recognized by GitHub-flavored markdown. Anything
      // else falls back to `text` (no highlighting).
      const fenceLang = (h.language || 'text')
        .toLowerCase()
        .replace(/[^a-z0-9+#-]/g, '');
      // Trim trailing newlines so the fence closes cleanly.
      let body = h.content.replace(/\n+$/, '');
      const lines = body.split('\n');
      let cut = 0;
      if (detail === 'hybrid' && lines.length > MAX_FULL_LINES) {
        cut = lines.length - MAX_FULL_LINES;
        body = lines.slice(0, MAX_FULL_LINES).join('\n');
      }
      const fence = fenceFor(body);
      out.push(fence + fenceLang);
      out.push(body);
      out.push(fence);
      out.push('');
      if (cut) {
        out.push(`… ${cut} more ${cut === 1 ? 'line' : 'lines'}: codebase_clip ${h.id} for the whole chunk`);
        out.push('');
      }

      const cap = caption(h);
      cap.push(`id: ${h.id}`);
      out.push(cap.join(' • '));
      out.push('');
    }
    if (brief.length) {
      out.push('---');
      out.push('');
      out.push(brief.length === sec.idx.length
        ? `One line each (codebase_clip <id> for the text):`
        : `${brief.length} more, one line each (codebase_clip <id> for the text):`);
      out.push('');
      for (const i of brief) {
        const h = args.hits[i];
        const cap = caption(h);
        if (args.bands && h.score < args.bands.check) cap[cap.findIndex((c) => c.startsWith('score: '))] += ' (noise)';
        cap.push(`id: ${h.id}`);
        out.push(`- ${h.label ? h.label + ' ' : ''}${cap.join(' • ')}`);
      }
      out.push('');
    }
  }

  // Drop the trailing blank line — markdown renderers tolerate it but
  // it's slightly cleaner without.
  while (out[out.length - 1] === '') out.pop();
  return out.join('\n');
}