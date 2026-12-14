/**
 * `codesearch status --verify`: does the collection hold what the ledger says, and does the
 * ledger match the files? The collection is the record (its rows carry each file's hash from
 * 0.8.0); the ledger is a cache of it. Drift is anything that makes them disagree:
 *
 * - missing:    the ledger lists a file the collection has no chunks for, though it exists and
 *               makes chunks (an empty file makes none, so it isn't missing).
 * - orphaned:   the collection has chunks for a file the ledger doesn't list. Normal runs never
 *               remove these, because deletions come from the ledger.
 * - mismatched: the rows' file hash differs from the ledger's (needs file_hash).
 * - mixed:      a file's rows carry more than one hash, or some carry none (needs file_hash):
 *               chunks from two versions of the file are mixed.
 *
 * Pending work (files changed or deleted since the last run) is reported too, but it is not
 * drift: the next run takes it. `--fix` removes orphaned rows of files that no longer exist,
 * drops the drifted files from the ledger, and runs an incremental index, which re-indexes
 * them (from the embedding cache where it can).
 */
import { CONFIG } from './config.js';
import fs from 'fs';
import { walkFiles, loadIndexState, saveIndexState, getChangedFiles, type FileEntry } from './walker.js';
import { chunkFile } from './chunker.js';
import { runIndexer, milvusStore, type IndexStore, type EmbedFn, type IndexResult } from './indexer.js';
import { acquireLock } from './lock.js';
import type { EmbedCache, CacheSettings } from './embed-cache.js';

export interface VerifyReport {
  /** Rows record file hashes (collections made from 0.8.0). Without them only paths are compared. */
  withHash: boolean;
  collectionFiles: number;
  ledgerFiles: number;
  treeFiles: number;
  missing: string[];
  orphaned: string[];
  mismatched: string[];
  mixed: string[];
  /** Files new or changed in the tree since the ledger (the next run indexes them). */
  pending: string[];
  /** Files in the ledger that are gone from the tree (the next run removes them). */
  removed: string[];
  drift: boolean;
}

export async function verifyIndex(opts: { store?: IndexStore } = {}): Promise<VerifyReport> {
  const store = opts.store ?? milvusStore;
  const withHash = await store.hasFileHash();
  const records = await store.fileRecords();
  const { state } = loadIndexState();
  const ledger = state.files;
  const tree = await walkFiles();

  const inTree = new Map(tree.map((f) => [f.relativePath, f]));
  const missing: string[] = [];
  const mismatched: string[] = [];
  for (const [p, rec] of Object.entries(ledger)) {
    const rows = records.get(p);
    if (!rows) {
      // Not drift: a file that is gone (the next run drops it from the ledger), or one that
      // makes no chunks at all (an empty file, say), which is indexed with nothing to store.
      const file = inTree.get(p);
      if (file && makesChunks(file)) missing.push(p);
      continue;
    }
    if (withHash && rec.hash && rows.length === 1 && rows[0] && rows[0] !== rec.hash) mismatched.push(p);
  }
  const orphaned = [...records.keys()].filter((p) => !(p in ledger));
  const mixed = withHash
    ? [...records].filter(([, hs]) => hs.length > 1 || hs.some((h) => !h)).map(([p]) => p)
    : [];

  const changes = getChangedFiles(tree, state);
  const sort = (a: string[]) => a.sort();
  return {
    withHash,
    collectionFiles: records.size,
    ledgerFiles: Object.keys(ledger).length,
    treeFiles: tree.length,
    missing: sort(missing),
    orphaned: sort(orphaned),
    mismatched: sort(mismatched),
    mixed: sort(mixed),
    pending: sort(changes.toIndex.map((c) => c.file.relativePath)),
    removed: sort(changes.toDelete),
    drift: missing.length + orphaned.length + mismatched.length + mixed.length > 0,
  };
}

function makesChunks(file: FileEntry): boolean {
  try {
    return chunkFile({ ...file, content: fs.readFileSync(file.absolutePath, 'utf-8') }).length > 0;
  } catch {
    return true; // can't tell: report it
  }
}

export function formatReport(r: VerifyReport, show = 10): string {
  const n = (x: number) => x.toLocaleString();
  const list = (label: string, paths: string[], what: string) => {
    if (paths.length === 0) return [`  ${label} 0`];
    const lines = [`  ${label} ${n(paths.length)}  (${what})`];
    paths.slice(0, show).forEach((p) => lines.push(`      ${p}`));
    if (paths.length > show) lines.push(`      ... and ${n(paths.length - show)} more`);
    return lines;
  };
  return [
    `Verify "${CONFIG.collectionName}": ${n(r.collectionFiles)} files in the collection, ${n(r.ledgerFiles)} in the ledger, ${n(r.treeFiles)} in the tree.`,
    r.withHash
      ? '  Rows record file hashes: comparing contents.'
      : '  Rows record no file hashes (collection made before 0.8.0): comparing paths only. `codesearch cache seed` then `codesearch index --full` adds them without re-embedding.',
    ...list('Missing:   ', r.missing, 'in the ledger, no chunks in the collection'),
    ...list('Orphaned:  ', r.orphaned, 'chunks in the collection, not in the ledger'),
    ...(r.withHash ? list('Mismatched:', r.mismatched, 'the rows hold another version than the ledger says') : []),
    ...(r.withHash ? list('Mixed:     ', r.mixed, 'chunks from more than one version of the file') : []),
    `  Pending:    ${n(r.pending.length)} changed and ${n(r.removed.length)} deleted since the last run (not drift: the next run takes them)`,
    r.drift ? 'DRIFT: the collection and the ledger disagree. `codesearch status --verify --fix` repairs it.' : 'No drift.',
  ].join('\n');
}

export interface FixOptions {
  store?: IndexStore;
  embed?: EmbedFn;
  cache?: EmbedCache | null;
  quiet?: boolean;
  /** The caller already holds the writer lock. */
  lockHeld?: boolean;
}

/**
 * Repair drift: delete orphaned rows of files that no longer exist, drop every drifted file from
 * the ledger, then run an incremental index, which re-indexes those files (replacing their rows
 * one file at a time) and picks up orphans that still exist as new files.
 */
export async function fixDrift(report: VerifyReport, opts: FixOptions = {}): Promise<IndexResult> {
  const store = opts.store ?? milvusStore;
  const release = opts.lockHeld ? () => {} : acquireLock('codesearch status --verify --fix');
  try {
    const inTree = new Set((await walkFiles()).map((f) => f.relativePath));
    const gone = report.orphaned.filter((p) => !inTree.has(p));
    if (gone.length > 0) await store.deleteFiles(gone);

    const { state } = loadIndexState();
    for (const p of [...report.missing, ...report.mismatched, ...report.mixed]) delete state.files[p];
    saveIndexState(state);

    return await runIndexer({ store, embed: opts.embed, cache: opts.cache, quiet: opts.quiet, lockHeld: true, prefix: '[fix] ' });
  } finally {
    release();
  }
}

/**
 * Fill the embedding cache from the vectors already in the collection, so a rebuild (say
 * `index --full`, to add file_hash to a collection made before 0.8.0) embeds nothing it already
 * has. `settings` must be what the collection was built with. A chunk longer than the 16,000
 * characters the collection keeps can't be matched; it is embedded again when it comes up.
 */
export async function seedCache(
  cache: EmbedCache,
  settings: CacheSettings,
  scan: (onBatch: (rows: { content: string; embedding: number[] }[]) => void) => Promise<void>,
): Promise<number> {
  let n = 0;
  await scan((rows) => {
    const usable = rows.filter((r) => typeof r.content === 'string' && Array.isArray(r.embedding) && r.embedding.length > 0);
    cache.putMany(settings, usable.map((r) => r.content), usable.map((r) => r.embedding), { onlyNew: true });
    n += usable.length;
  });
  return n;
}
