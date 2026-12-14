import fs from 'fs';
import { createHash } from 'crypto';
import path from 'path';
import { glob } from 'glob';
import ignore from 'ignore';
import { CONFIG } from './config.js';

export interface FileEntry {
  absolutePath: string;
  relativePath: string;
  language: string;
  module: string;
  lastModified: string;
  /** stat mtime in whole milliseconds and size in bytes: the fast pre-check before hashing. */
  mtimeMs: number;
  size: number;
  /** Set by the indexer once it has read the file for its batch (see chunker readContent). */
  content?: string;
}

const LANGUAGE_MAP: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.jsx': 'jsx',
  '.md': 'markdown',
  '.json': 'json',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.css': 'css',
  '.scss': 'scss',
  '.html': 'html',
  '.sh': 'shell',
  '.sql': 'sql',
  '.tf': 'terraform',
  '.py': 'python',
  // C/C++. Mapped to 'cpp' so the walker COLLECTS these files — they were
  // previously unmapped and silently dropped, which hid ~91% of a C++ codebase.
  // chunkFile() has a `case 'cpp'` that routes them through chunkCpp(), a
  // tree-sitter path giving real declaration boundaries and symbol names. The
  // grammar is lazy-loaded and degrades to chunkFallback() if unavailable.
  '.cpp': 'cpp',
  // `.h` is ambiguous (C vs C++ header). Treated as C++: the overwhelmingly
  // common case in modern codebases. tree-sitter-cpp parses plain C headers
  // without erroring, so the choice only affects the stored `language` field.
  '.h': 'cpp',
  '.hpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  // Header-only inline implementations, e.g. rippled's `*.ipp`.
  '.ipp': 'cpp',
  // X-macro tables. These are NOT valid C++ — they are a list of top-level
  // macro invocations (`TRANSACTION(...)`, `TYPED_SFIELD(...)`) consumed by
  // `#include` into a generator, so tree-sitter parses them into noise. Mapped
  // to their own language so chunkFile() routes them to chunkMacro(), which
  // splits on invocation boundaries and keeps one entry per chunk.
  //
  // Unmapped extensions are silently dropped by walkFiles(), and these files
  // are where a C++ project's authoritative tables live. In rippled that is
  // `include/xrpl/protocol/detail/*.macro`: every transaction's field list and
  // every serialized field's type/code live in these five files. Dropping them
  // makes the index unable to answer "which fields does transaction X accept?"
  // — precisely the question a protocol audit asks.
  '.macro': 'macro',
};

function detectModule(relativePath: string): string {
  // First path segment under the project root is the module name.
  const parts = relativePath.split(path.sep);
  if (parts.length > 1) return parts[0];

  // Server-side modules often live under server/src/modules/{module}/...
  const serverModuleMatch = relativePath.match(
    /^server\/src\/modules\/([^/]+)/,
  );
  if (serverModuleMatch) return serverModuleMatch[1];

  if (relativePath.startsWith('docs/')) return 'docs';
  if (relativePath.startsWith('wiki/')) return 'wiki';

  return 'root';
}

function detectLanguage(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return LANGUAGE_MAP[ext] || 'text';
}

/**
 * Which paths the indexer takes: not ignored (root .gitignore, excludePatterns, the ledgers)
 * and of a language it knows or a text file it accepts. `relativePath` is from the workspace
 * root. Used for the working tree (walkFiles) and for a branch's tree (track's estimate).
 */
export function makeFileFilter(): (relativePath: string) => boolean {
  const ig = ignore();
  const gitignorePath = path.join(CONFIG.workspaceRoot, '.gitignore');
  if (fs.existsSync(gitignorePath)) {
    ig.add(fs.readFileSync(gitignorePath, 'utf-8'));
  }
  ig.add(CONFIG.excludePatterns);
  // The indexer's own ledgers, in case an indexDirs entry covers the project root.
  ig.add(STATE_FILE_PATTERN);

  return (relativePath: string) => {
    if (ig.ignores(relativePath)) return false;
    const match = path.basename(relativePath);
    // Skip files with unknown extensions unless likely text
    const lang = detectLanguage(relativePath);
    if (lang === 'text' && !match.endsWith('.txt') && !match.endsWith('.md')) {
      const ext = path.extname(match);
      if (!ext || LANGUAGE_MAP[ext] === undefined) {
        if (!['.env', '.gitignore', '.dockerignore', '.editorconfig', '.prettierrc'].some((e) => match.endsWith(e))) {
          return false;
        }
      }
    }
    return true;
  };
}

/** A FileEntry for a path whose stat is known (or made up, for a file read from git). */
export function fileEntry(relativePath: string, stat: { mtime: Date; mtimeMs: number; size: number }): FileEntry {
  const absolutePath = path.join(CONFIG.workspaceRoot, relativePath);
  return {
    absolutePath,
    relativePath,
    language: detectLanguage(absolutePath),
    module: detectModule(relativePath),
    lastModified: stat.mtime.toISOString(),
    mtimeMs: Math.floor(stat.mtimeMs),
    size: stat.size,
  };
}

export async function walkFiles(): Promise<FileEntry[]> {
  const accept = makeFileFilter();
  const files: FileEntry[] = [];

  for (const dir of CONFIG.indexDirs) {
    const dirPath = path.join(CONFIG.workspaceRoot, dir);
    if (!fs.existsSync(dirPath)) {
      continue; // silently skip — many projects won't have all of these
    }

    // An entry may name a single file (e.g. a root README.md or AGENTS.md). Globbing
    // '**/*' with a file as cwd matches nothing, so such an entry used to be silently empty.
    const isFile = fs.statSync(dirPath).isFile();
    const matches = isFile
      ? [path.basename(dirPath)]
      : await glob('**/*', {
          cwd: dirPath,
          nodir: true,
          absolute: false,
          dot: false,
        });

    for (const match of matches) {
      const relativePath = isFile ? path.normalize(dir) : path.join(dir, match);
      if (!accept(relativePath)) continue;
      files.push(fileEntry(relativePath, fs.statSync(path.join(CONFIG.workspaceRoot, relativePath))));
    }
  }

  return files;
}

/** Matches every ledger file (legacy and per-collection), so neither walker nor watcher indexes them. */
export const STATE_FILE_PATTERN = '.search-index-state*.json';

export function hashContent(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** What the ledger knows about one indexed file. */
export interface FileRecord {
  /** sha256 of the file's text when its chunks were embedded. '' = migrated from a pre-0.5 ledger. */
  hash: string;
  mtimeMs: number;
  /** -1 = unknown (migrated from a pre-0.5 ledger). */
  size: number;
}

/**
 * The ledger: which version of each file the collection holds. Saved after every embed batch,
 * atomically, so an interrupted run resumes where it stopped.
 */
export interface IndexState {
  version: 2;
  collectionName: string;
  lastIndexedAt: string;
  files: Record<string, FileRecord>;
}

interface LegacyIndexState {
  lastIndexedAt?: string;
  fileHashes?: Record<string, string>; // relativePath -> mtime ISO
}

export function emptyState(): IndexState {
  return { version: 2, collectionName: CONFIG.collectionName, lastIndexedAt: '', files: {} };
}

/**
 * Load this collection's ledger. When it doesn't exist yet, read the pre-0.5
 * `.search-index-state.json` once as a migration: its mtimes stand in until each file is
 * hashed. The legacy file is never written or removed (an older install may still use it).
 */
export function loadIndexState(): { state: IndexState; source: 'current' | 'legacy' | 'none' } {
  if (fs.existsSync(CONFIG.stateFile)) {
    try {
      const raw = JSON.parse(fs.readFileSync(CONFIG.stateFile, 'utf-8'));
      if (raw?.version === 2 && raw.files && typeof raw.files === 'object') {
        return { state: { ...emptyState(), ...raw, collectionName: CONFIG.collectionName }, source: 'current' };
      }
    } catch {
      /* corrupt: fall through and rebuild */
    }
  }
  if (fs.existsSync(CONFIG.legacyStateFile)) {
    try {
      const raw = JSON.parse(fs.readFileSync(CONFIG.legacyStateFile, 'utf-8')) as LegacyIndexState;
      const state = emptyState();
      state.lastIndexedAt = raw.lastIndexedAt ?? '';
      for (const [rel, iso] of Object.entries(raw.fileHashes ?? {})) {
        const ms = Date.parse(iso);
        if (Number.isFinite(ms)) state.files[rel] = { hash: '', mtimeMs: ms, size: -1 };
      }
      return { state, source: 'legacy' };
    } catch {
      /* unreadable: start empty */
    }
  }
  return { state: emptyState(), source: 'none' };
}

/** Write the ledger to a temp file, then rename it over the old one: a crash never leaves half a file. */
export function saveIndexState(state: IndexState): void {
  const tmp = `${CONFIG.stateFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, CONFIG.stateFile);
}

export interface ChangedFile {
  file: FileEntry;
  /** sha256 of the contents the scan saw. The indexer re-reads the file before its batch and skips it if this no longer matches. */
  hash: string;
}

export interface Changes {
  toIndex: ChangedFile[];
  /** relativePaths in the ledger that no longer exist. */
  toDelete: string[];
  /** Files whose mtime/size moved but whose contents did not: new ledger records, nothing to embed. */
  touched: Record<string, FileRecord>;
  /** How many files the scan had to read and hash (mtime or size differed from the ledger). */
  hashed: number;
}

/**
 * Decide what to embed by file contents. mtime + size are only a fast pre-check: when both
 * match the ledger the file is skipped unread; otherwise it is hashed and compared. A branch
 * switch that rewrites files with the same contents therefore embeds nothing.
 */
export function getChangedFiles(
  files: FileEntry[],
  state: IndexState,
  read: (file: FileEntry) => string = (f) => fs.readFileSync(f.absolutePath, 'utf-8'),
): Changes {
  const toIndex: ChangedFile[] = [];
  const touched: Record<string, FileRecord> = {};
  let hashed = 0;
  const currentPaths = new Set(files.map((f) => f.relativePath));

  for (const file of files) {
    const rec = state.files[file.relativePath];
    if (rec && rec.hash && rec.mtimeMs === file.mtimeMs && rec.size === file.size) continue;

    let text: string;
    try {
      text = read(file);
    } catch {
      continue; // vanished or unreadable since the walk; the next scan sees it
    }
    hashed++;
    const hash = hashContent(text);
    const record = { hash, mtimeMs: file.mtimeMs, size: file.size };
    // A migrated record holds the old ledger's ISO mtime (stat.mtime, which Node rounds), so
    // compare it the way the old ledger did.
    const legacyMatch = rec?.hash === '' && rec.mtimeMs === Date.parse(file.lastModified);
    if (rec && (rec.hash === hash || legacyMatch)) {
      // Same contents (or, for a migrated pre-0.5 record, same mtime as when it was indexed).
      touched[file.relativePath] = record;
    } else {
      toIndex.push({ file, hash });
    }
  }

  const toDelete = Object.keys(state.files).filter((p) => !currentPaths.has(p));
  return { toIndex, toDelete, touched, hashed };
}
