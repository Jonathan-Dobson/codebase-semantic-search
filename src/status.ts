/**
 * Status labels: which search hits come from outdated material.
 *
 * Worked out when a search answers, not stored in the index, so a label is
 * right as soon as a file's status line changes and no reindex is needed.
 *
 * One rule, first match wins:
 *   archived           the file is under a `statusRules.archivePaths` folder
 *   superseded         a status line near the top of a Markdown file says
 *                      superseded, replaced by or obsolete
 *   partly-superseded  the same line says "partly superseded"
 *   current            everything else
 *
 * A status line is a line in the first `headerLines` lines that starts
 * (after an optional `>`; never a list item) with bold `**Status…**` or
 * `**Superseded…**`, or a heading that starts with "Superseded". Its
 * paragraph (up to a blank line, at most 6 lines) is read for the keywords,
 * the first ISO date and the first link, which names the replacement. An
 * archived file with no link of its own takes its replacement from an
 * `statusRules.indexFiles` entry that links it and says "superseded by [x](y)".
 *
 * Deliberately not in the rule: guessing from age or dates in file names.
 */
import fs from 'fs';
import path from 'path';

export type Status = 'current' | 'archived' | 'superseded' | 'partly-superseded';

export interface FileStatus {
  status: Status;
  /** Workspace-relative path or `#N` of what replaced it, when named. */
  supersededBy?: string;
  /** The date on the status line (YYYY-MM-DD), when it has one. */
  statusDate?: string;
}

export interface StatusRules {
  archivePaths: string[];
  indexFiles: string[];
  headerLines: number;
  /** Rank multiplier for anything not current (1 = no change). */
  penalty: number;
}

export const DEFAULT_STATUS_RULES: StatusRules = {
  archivePaths: [],
  indexFiles: [],
  headerLines: 20,
  penalty: 0.9,
};

const CURRENT: FileStatus = { status: 'current' };
const MARKDOWN = /\.(md|mdx|markdown)$/i;
// An optional warning sign or other symbol may sit before the bold or after the #s
// (not - or +: a list item is never a status line).
const SYMBOL = '(?:[^\\w\\s*#>|[+\\-]+\\s*)?';
const STATUS_START = new RegExp(
  `^\\s*(?:>\\s*)*${SYMBOL}(?:\\*\\*\\s*${SYMBOL}(?:status\\b|superseded\\b)|#{1,6}\\s*${SYMBOL}superseded\\b)`,
  'iu',
);
const SUPERSEDED_WORDS = /\b(superseded|replaced by|obsolete)\b/i;
const PARTLY = /\bpartly\s+superseded\b|\bsuperseded\s+in\s+part\b/i;
const DATE = /\b(\d{4}-\d{2}-\d{2})\b/;
const LINK = /\[[^\]]*\]\(([^)\s]+)\)/;
const ISSUE = /(?:^|[\s(])#(\d+)\b/;

/** Normalise a rules object from a hand-edited config. */
export function resolveStatusRules(raw: unknown): StatusRules {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<StatusRules>;
  const strings = (v: unknown): string[] =>
    Array.isArray(v)
      ? v.filter((s): s is string => typeof s === 'string' && s.trim() !== '').map((s) => s.trim().replace(/^\.?\//, ''))
      : [];
  const penalty = Number(r.penalty);
  const headerLines = Number(r.headerLines);
  return {
    archivePaths: strings(r.archivePaths),
    indexFiles: strings(r.indexFiles),
    headerLines: Number.isInteger(headerLines) && headerLines > 0 ? headerLines : DEFAULT_STATUS_RULES.headerLines,
    penalty: Number.isFinite(penalty) && penalty > 0 && penalty <= 1 ? penalty : DEFAULT_STATUS_RULES.penalty,
  };
}

/** A link target from a file in `fromDir`, as a workspace-relative path (anchor dropped). */
export function resolveLink(target: string, fromDir: string): string {
  if (/^[a-z]+:\/\//i.test(target)) return target;
  const noAnchor = target.split('#')[0];
  if (!noAnchor) return target;
  return path.posix.normalize(path.posix.join(fromDir, noAnchor)).replace(/^\.\//, '');
}

const LIST_ITEM = /^\s*(?:>\s*)*[-*]\s+/;
const SUPERSEDED_BY = /\b(?:superseded|replaced)\s+(?:[\w\s]{0,40}?\s)?by\s+(?:the\s+)?(?:[^\[\s]+\s+){0,3}?\[[^\]]*\]\(([^)\s]+)\)/i;
/** "Current state: [x](y)", "the current handoff is [x](y)". */
const CURRENT_IS = /\bcurrent\b[^.\[]{0,60}\[[^\]]*\]\(([^)\s]+)\)/i;
const DOC_TARGET = /\.(md|mdx|markdown|csv|txt)(#.*)?$/i;

/** Sentences of a status paragraph: split at a full stop followed by a space. */
function sentences(block: string): string[] {
  return block.split(/(?<=[.!?])\s+(?=[^a-z\s])/);
}

/**
 * The status a file's own header gives, from its text. Pure; exported for tests.
 *
 * Only the status paragraph counts (it ends at a blank line or a list item,
 * because a list under a status line describes parts, not the file), and the
 * superseded words count only in its first sentence ("Superseded statements in
 * the dated sections: ..." in a later sentence is about parts too). The
 * replacement is the link right after "superseded by" / "replaced by", else
 * a link after "current" ("Current state: [x](y)"), else the first link to a
 * document in the first two sentences, else an issue number in the first
 * sentence; a link to code is evidence, not a replacement.
 */
export function statusFromText(text: string, relPath: string, headerLines: number): FileStatus | undefined {
  const lines = text.split('\n').slice(0, headerLines);
  for (let i = 0; i < lines.length; i++) {
    if (!STATUS_START.test(lines[i])) continue;
    const para: string[] = [];
    for (let j = i; j < lines.length && para.length < 6; j++) {
      const stripped = lines[j].replace(/^\s*(?:>\s*)*/, '');
      if (j > i && (stripped.trim() === '' || LIST_ITEM.test(lines[j]))) break;
      para.push(stripped);
    }
    const block = para.join(' ');
    const parts = sentences(block);
    if (!SUPERSEDED_WORDS.test(parts[0])) continue;
    const out: FileStatus = { status: PARTLY.test(parts[0]) ? 'partly-superseded' : 'superseded' };
    const date = block.match(DATE);
    if (date) out.statusDate = date[1];
    const fromDir = path.posix.dirname(relPath);
    const by = block.match(SUPERSEDED_BY);
    const early = parts.slice(0, 2).join(' ');
    const docLink = [...early.matchAll(new RegExp(LINK.source, 'g'))].find((m) => DOC_TARGET.test(m[1]));
    const current = block.match(CURRENT_IS);
    const issue = parts[0].match(ISSUE);
    if (by) out.supersededBy = resolveLink(by[1], fromDir);
    else if (current) out.supersededBy = resolveLink(current[1], fromDir);
    else if (docLink) out.supersededBy = resolveLink(docLink[1], fromDir);
    else if (issue) out.supersededBy = `#${issue[1]}`;
    return out;
  }
  return undefined;
}

/**
 * Replacements named by an index file: for each line that links an archived
 * file and says "superseded by [x](y)", archived path → y. Pure; exported for tests.
 */
export function replacementsFromIndex(text: string, indexRel: string): Map<string, string> {
  const dir = path.posix.dirname(indexRel);
  const map = new Map<string, string>();
  for (const line of text.split('\n')) {
    const by = line.match(/superseded\s+(?:in\s+part\s+)?by\s+(?:the\s+\w+\s+)?\[[^\]]*\]\(([^)\s]+)\)/i);
    if (!by) continue;
    const first = line.match(LINK);
    if (!first || first[1] === by[1]) continue;
    map.set(resolveLink(first[1], dir), resolveLink(by[1], dir));
  }
  return map;
}

function isUnder(relPath: string, folders: readonly string[]): boolean {
  return folders.some((f) => {
    const dir = f.endsWith('/') ? f : `${f}/`;
    return relPath === f || relPath.startsWith(dir);
  });
}

/**
 * Status lookups against the working tree, cached by file mtime and size.
 * One per server process.
 */
export class StatusResolver {
  private cache = new Map<string, { key: string; status: FileStatus }>();
  private index?: { key: string; map: Map<string, string> };

  constructor(
    private readonly workspaceRoot: string,
    readonly rules: StatusRules,
  ) {}

  private statKey(abs: string): string | undefined {
    try {
      const s = fs.statSync(abs);
      return `${s.mtimeMs}:${s.size}`;
    } catch {
      return undefined;
    }
  }

  private headerOf(abs: string): string {
    // The header is in the first few KB; don't read a large file whole.
    const fd = fs.openSync(abs, 'r');
    try {
      const buf = Buffer.alloc(16384);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.subarray(0, n).toString('utf-8');
    } finally {
      fs.closeSync(fd);
    }
  }

  private indexMap(): Map<string, string> {
    const keys = this.rules.indexFiles.map((f) => `${f}=${this.statKey(path.join(this.workspaceRoot, f)) ?? '-'}`).join('|');
    if (this.index?.key === keys) return this.index.map;
    const map = new Map<string, string>();
    for (const f of this.rules.indexFiles) {
      try {
        const text = fs.readFileSync(path.join(this.workspaceRoot, f), 'utf-8');
        for (const [k, v] of replacementsFromIndex(text, f)) map.set(k, v);
      } catch {
        // A missing index file names nothing.
      }
    }
    this.index = { key: keys, map };
    return map;
  }

  get(relPath: string): FileStatus {
    const abs = path.join(this.workspaceRoot, relPath);
    const key = this.statKey(abs);
    if (!key) return CURRENT;
    const hit = this.cache.get(relPath);
    if (hit && hit.key === key) return this.withIndex(relPath, hit.status);

    let status: FileStatus = CURRENT;
    const archived = isUnder(relPath, this.rules.archivePaths);
    let own: FileStatus | undefined;
    if (MARKDOWN.test(relPath)) {
      try {
        own = statusFromText(this.headerOf(abs), relPath, this.rules.headerLines);
      } catch {
        own = undefined;
      }
    }
    if (archived) status = { ...(own ?? {}), status: 'archived' };
    else if (own) status = own;
    this.cache.set(relPath, { key, status });
    return this.withIndex(relPath, status);
  }

  private withIndex(relPath: string, s: FileStatus): FileStatus {
    if (s.status === 'current' || s.supersededBy) return s;
    const by = this.indexMap().get(relPath);
    return by ? { ...s, supersededBy: by } : s;
  }
}

/** The one-line label a markdown result shows above an outdated hit. */
export function statusLabel(s: FileStatus): string | undefined {
  if (s.status === 'current') return undefined;
  const date = s.statusDate ? `, ${s.statusDate}` : '';
  if (s.status === 'archived') {
    return `[ARCHIVED${s.supersededBy ? `, superseded by ${s.supersededBy}` : ''}${date}]`;
  }
  const word = s.status === 'partly-superseded' ? 'PARTLY SUPERSEDED' : 'SUPERSEDED';
  return `[${word}${s.supersededBy ? ` by ${s.supersededBy}` : ''}${date}]`;
}
