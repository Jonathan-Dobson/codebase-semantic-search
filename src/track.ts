/**
 * Branch tracking. A collection reflects exactly one branch, chosen on purpose with
 * `codesearch track <branch>`, because choosing it builds a whole index. With no tracked
 * branch the watcher indexes nothing on its own. With one, it indexes only while HEAD is on
 * that branch and git isn't mid-rebase/merge/etc.; otherwise it pauses, and runs one catch-up
 * when HEAD comes back.
 *
 * The choice is per machine, in CONFIG.trackFile (outside the project, keyed like the writer
 * lock), not in the committed .codesearchrc.json. The same file records the commit the
 * collection was last brought up to date with.
 */
import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { CONFIG } from './config.js';
import { findGitDir, currentBranch, operationInProgress, headCommit, branchCommit, treeFiles, readBlobs } from './git.js';
import { walkFiles, loadIndexState, getChangedFiles, hashContent, makeFileFilter, fileEntry, type FileEntry } from './walker.js';
import { chunkFile } from './chunker.js';
import { openEmbedCache, type EmbedCache } from './embed-cache.js';
import { runIndexer, milvusStore, reconcileLegacyLedger, type IndexStore, type EmbedFn, type IndexResult } from './indexer.js';
import { LockHeldError } from './lock.js';

export interface TrackState {
  branch: string;
  trackedAt: string;
  /** The workspace `track` was run from (informational: any worktree on the branch may index). */
  workspaceRoot: string;
  /** The commit HEAD was at when the collection was last fully brought up to date; null = not yet. */
  indexedCommit: string | null;
  indexedAt: string | null;
}

export function readTrack(file = CONFIG.trackFile): TrackState | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
    return raw && typeof raw.branch === 'string' && raw.branch ? (raw as TrackState) : null;
  } catch {
    return null;
  }
}

function writeTrack(state: TrackState, file = CONFIG.trackFile): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

/** Forget the tracked branch. Returns what was tracked, if anything. */
export function clearTrack(file = CONFIG.trackFile): TrackState | null {
  const was = readTrack(file);
  fs.rmSync(file, { force: true });
  return was;
}

/**
 * After a complete run on the tracked branch: record the commit the collection now reflects.
 * Does nothing when the branch isn't tracked, HEAD isn't on it, or HEAD moved during the run.
 */
export function recordIndexedCommit(expectCommit?: string | null): void {
  const t = readTrack();
  if (!t || pauseReason(t.branch) !== null) return;
  const commit = headCommit(CONFIG.workspaceRoot);
  if (!commit || (expectCommit !== undefined && expectCommit !== commit)) return;
  writeTrack({ ...t, indexedCommit: commit, indexedAt: new Date().toISOString() });
}

/**
 * Why indexing must wait for `branch`, or null when HEAD is on it and git is idle. The
 * reason reads as the end of "paused: ...".
 */
export function pauseReason(branch: string, gitDir = findGitDir(CONFIG.workspaceRoot)): string | null {
  if (!gitDir) return `${CONFIG.workspaceRoot} is not in a git repository`;
  const op = operationInProgress(gitDir);
  if (op) return `git is in the middle of ${op}`;
  const head = currentBranch(gitDir);
  if (head === null) return `HEAD is detached, not on ${branch}`;
  if (head !== branch) return `HEAD is on ${head}, not ${branch}`;
  return null;
}

/** One line for status and stats: what the collection tracks and reflects. */
export function describeTracking(t = readTrack()): string {
  if (!t) return 'no branch tracked: the watcher does not reindex on file changes (codesearch track <branch>)';
  const at = t.indexedCommit ? `${t.indexedCommit.slice(0, 12)} (indexed ${t.indexedAt})` : 'not indexed yet';
  return `${t.branch}; the collection reflects ${t.branch} @ ${at}`;
}

export interface TrackEstimate {
  branch: string;
  /** The branch's commit the estimate was made against. */
  commit: string | null;
  /** True when HEAD is on the branch, so the working tree (with any local edits) was read. */
  fromWorkingTree: boolean;
  files: number;
  filesToIndex: number;
  filesToRemove: number;
  chunksToStore: number;
  cacheHits: number;
  embedsNeeded: number;
}

/**
 * What tracking `branch` would cost: the files that differ from what the collection holds, the
 * chunks they make, and how many of those the embedding cache already has. Reads the working
 * tree when HEAD is on the branch, else the branch's committed tree.
 */
export async function estimateTrack(branch: string, opts: { store?: IndexStore; cache?: EmbedCache | null } = {}): Promise<TrackEstimate> {
  const store = opts.store ?? milvusStore;
  const root = CONFIG.workspaceRoot;
  const gitDir = findGitDir(root);
  const onBranch = !!gitDir && currentBranch(gitDir) === branch;

  let { state, source } = loadIndexState();
  if (Object.keys(state.files).length > 0 && (await store.count().catch(() => 0)) === 0) {
    state = { ...state, files: {} }; // an empty collection: the ledger is out of date
  } else if (source === 'legacy') {
    state = await reconcileLegacyLedger(store, state);
  }

  // The branch's files and their contents: [entry, text] for each file that needs indexing.
  let files: number;
  let toIndex: { entry: FileEntry; text: string }[] = [];
  let toRemove: number;
  if (onBranch) {
    const all = await walkFiles();
    const changes = getChangedFiles(all, state);
    files = all.length;
    toIndex = changes.toIndex.map((c) => ({ entry: c.file, text: fs.readFileSync(c.file.absolutePath, 'utf-8') }));
    toRemove = changes.toDelete.length;
  } else {
    const accept = makeFileFilter();
    const listed = treeFiles(root, `refs/heads/${branch}`, CONFIG.indexDirs).filter((f) => accept(f.path));
    files = listed.length;
    const texts = readBlobs(root, listed.map((f) => f.blob));
    const now = new Date();
    listed.forEach((f, i) => {
      const rec = state.files[f.path];
      if (rec && rec.hash && rec.hash === hashContent(texts[i])) return;
      toIndex.push({ entry: fileEntry(f.path, { mtime: now, mtimeMs: now.getTime(), size: texts[i].length }), text: texts[i] });
    });
    const inBranch = new Set(listed.map((f) => f.path));
    toRemove = Object.keys(state.files).filter((p) => !inBranch.has(p)).length;
  }

  const texts: string[] = [];
  for (const { entry, text } of toIndex) {
    try {
      for (const c of chunkFile({ ...entry, content: text })) texts.push(c.content);
    } catch {
      /* the run will report it */
    }
  }

  const ownCache = opts.cache === undefined && CONFIG.embeddingCache;
  const cache = ownCache ? await openEmbedCache(CONFIG.cacheFile, () => {}) : opts.cache ?? null;
  let cacheHits = 0;
  try {
    if (cache) cacheHits = cache.countCached({ embeddingModel: CONFIG.embeddingModel, documentPrefix: CONFIG.documentPrefix }, texts);
  } finally {
    if (ownCache) cache?.close();
  }

  return {
    branch,
    commit: branchCommit(root, branch),
    fromWorkingTree: onBranch,
    files,
    filesToIndex: toIndex.length,
    filesToRemove: toRemove,
    chunksToStore: texts.length,
    cacheHits,
    embedsNeeded: texts.length - cacheHits,
  };
}

export function formatEstimate(e: TrackEstimate): string {
  const n = (x: number) => x.toLocaleString();
  return [
    `Tracking ${e.branch} makes collection "${CONFIG.collectionName}" reflect ${e.branch}`
      + (e.commit ? ` (now at ${e.commit.slice(0, 12)})` : '') + '.',
    `  Read from:        ${e.fromWorkingTree ? 'the working tree (HEAD is on it, local edits included)' : `the branch's last commit (HEAD is elsewhere)`}`,
    `  Files:            ${n(e.files)} in the branch; ${n(e.filesToIndex)} to index, ${n(e.filesToRemove)} to remove from the collection`,
    `  Chunks to store:  ${n(e.chunksToStore)}`,
    `  From the cache:   ${n(e.cacheHits)}`,
    `  To embed:         ${n(e.embedsNeeded)}${e.embedsNeeded > 0 ? '  (the slow part: the model embeds each one)' : ''}`,
  ].join('\n');
}

/** Ask on the terminal; anything but y/yes is no. */
export async function askYesNo(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise<string>((resolve) => rl.question(`${question} [y/N] `, resolve));
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

export interface TrackOptions {
  branch: string;
  /** Skip the question (scripts). */
  yes?: boolean;
  /** Record the choice only; don't index now even if HEAD is on the branch. */
  noIndex?: boolean;
  /** How to ask; default: the terminal, refusing when stdin isn't one. */
  confirm?: (question: string) => Promise<boolean>;
  log?: (msg: string) => void;
  store?: IndexStore;
  embed?: EmbedFn;
  cache?: EmbedCache | null;
  quiet?: boolean;
}

export type TrackOutcome =
  | { status: 'tracked'; estimate: TrackEstimate; indexed: IndexResult | null; note: string }
  | { status: 'declined' | 'unchanged'; estimate: TrackEstimate | null };

export class TrackError extends Error {}

export async function runTrack(opts: TrackOptions): Promise<TrackOutcome> {
  const log = opts.log ?? console.log;
  const root = CONFIG.workspaceRoot;
  if (!findGitDir(root)) throw new TrackError(`${root} is not in a git repository; only a git branch can be tracked.`);
  if (!branchCommit(root, opts.branch)) throw new TrackError(`There is no local branch "${opts.branch}".`);

  const was = readTrack();
  if (was?.branch === opts.branch) {
    log(`Already tracking ${opts.branch}. ${describeTracking(was)}`);
    return { status: 'unchanged', estimate: null };
  }

  const estimate = await estimateTrack(opts.branch, { store: opts.store, cache: opts.cache });
  log(formatEstimate(estimate));
  if (was) log(`  Replaces:         ${was.branch} (tracked now; the collection will move to ${opts.branch})`);

  if (!opts.yes) {
    const confirm = opts.confirm ?? (process.stdin.isTTY ? askYesNo : null);
    if (!confirm) throw new TrackError('Not a terminal, so nothing was asked: pass --yes to track without asking.');
    if (!(await confirm(`Track ${opts.branch}?`))) {
      log('Nothing changed.');
      return { status: 'declined', estimate };
    }
  }

  writeTrack({ branch: opts.branch, trackedAt: new Date().toISOString(), workspaceRoot: root, indexedCommit: null, indexedAt: null });

  const pause = pauseReason(opts.branch);
  let indexed: IndexResult | null = null;
  let note: string;
  if (pause) {
    note = `Tracking ${opts.branch}. Indexing waits: ${pause}. A watcher catches up when HEAD is on ${opts.branch}.`;
  } else if (opts.noIndex) {
    note = `Tracking ${opts.branch}. Not indexed now (--no-index): a running watcher catches up, or run codesearch index.`;
  } else {
    const commit = headCommit(root);
    try {
      indexed = await runIndexer({ store: opts.store, embed: opts.embed, cache: opts.cache, quiet: opts.quiet });
      if (!indexed.stopped) recordIndexedCommit(commit);
      note = `Tracking ${opts.branch}; the collection is up to date with it.`;
    } catch (err) {
      if (!(err instanceof LockHeldError)) throw err;
      note = `Tracking ${opts.branch}. A watcher holds the collection (pid ${err.holder.pid}); it sees the change and catches up.`;
    }
  }
  log(note);
  return { status: 'tracked', estimate, indexed, note };
}

/** Fields for GET /stats and codebase_stats: which branch the collection reflects, at which commit. */
export function trackingStats(): { trackedBranch: string | null; indexedCommit: string | null; indexedAt: string | null; trackingPaused: string | null } {
  const t = readTrack();
  return {
    trackedBranch: t?.branch ?? null,
    indexedCommit: t?.indexedCommit ?? null,
    indexedAt: t?.indexedAt ?? null,
    trackingPaused: t ? pauseReason(t.branch) : null,
  };
}
