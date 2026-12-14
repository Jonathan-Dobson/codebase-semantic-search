/**
 * File watcher: keeps the index in step with the working tree.
 *
 * Every file event sets one "rescan needed" flag; a run scans the whole tree, so one flag is
 * enough however many events arrive. Runs are held back while git is busy: no run starts while
 * the git dir has an `index.lock`, or until HEAD (and ORIG_HEAD/FETCH_HEAD) have been still for
 * GIT_SETTLE_MS. If the flag is set again while a run is embedding, the run saves its progress
 * and stops at its next batch, and a fresh scan follows once things settle.
 *
 * With `watchBranch` set, runs happen only while HEAD is on that branch: off it, the flag is
 * dropped, and when HEAD comes back a full rescan is queued.
 */
import chokidar, { type FSWatcher } from 'chokidar';
import fs from 'fs';
import path from 'path';
import ignore from 'ignore';
import { CONFIG } from './config.js';
import { STATE_FILE_PATTERN } from './walker.js';
import { runIndexer, milvusStore, ollamaEmbed, type IndexStore, type EmbedFn, type IndexResult } from './indexer.js';
import { acquireLock } from './lock.js';

// After the last file event, wait this long before re-indexing. Lets bursts
// of editor saves (which fire multiple events) collapse into a single run.
export const DEBOUNCE_MS = 1500;
// After HEAD / ORIG_HEAD / FETCH_HEAD last moved, wait this long before a run may start.
export const GIT_SETTLE_MS = 3000;
// How often to look at the git dir.
export const GIT_POLL_MS = 500;

export interface WatcherOptions {
  debounceMs?: number;
  gitSettleMs?: number;
  gitPollMs?: number;
  store?: IndexStore;
  embed?: EmbedFn;
  /** No progress output from runs (tests). */
  quiet?: boolean;
  /** Called after every run (tests). */
  onRun?: (result: IndexResult) => void;
  /** Overrides CONFIG.watchBranch (tests). */
  watchBranch?: string;
}

export interface WatcherHandle {
  watcher: FSWatcher;
  /** Stop watching and release the writer lock. Waits for an in-flight run to stop. */
  close(): Promise<void>;
  /** Resolves when no run is in flight or pending. */
  idle(): Promise<void>;
}

function buildIgnoreMatcher() {
  const ig = ignore();
  const gitignorePath = path.join(CONFIG.workspaceRoot, '.gitignore');
  if (fs.existsSync(gitignorePath)) {
    ig.add(fs.readFileSync(gitignorePath, 'utf-8'));
  }
  ig.add(CONFIG.excludePatterns);
  ig.add(STATE_FILE_PATTERN);

  return (absolutePath: string): boolean => {
    const rel = path.relative(CONFIG.workspaceRoot, absolutePath);
    if (!rel || rel.startsWith('..')) return true;

    const underIndexDir = CONFIG.indexDirs.some(
      (d) => rel === d || rel.startsWith(d + path.sep),
    );
    if (!underIndexDir) return true;

    return ig.ignores(rel);
  };
}

/**
 * The git dir for the workspace: `.git` itself, or for a worktree (where `.git` is a file
 * saying `gitdir: ...`) the worktree's own git dir, which is where its index.lock and HEAD live.
 */
export function findGitDir(start: string): string | null {
  let dir = path.resolve(start);
  while (true) {
    const dotGit = path.join(dir, '.git');
    try {
      const st = fs.statSync(dotGit);
      if (st.isDirectory()) return dotGit;
      if (st.isFile()) {
        const m = fs.readFileSync(dotGit, 'utf-8').match(/^gitdir:\s*(.+)\s*$/m);
        if (m) return path.resolve(dir, m[1].trim());
      }
    } catch {
      /* not here */
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** The branch HEAD names (`ref: refs/heads/<branch>`), or null when detached or unreadable. */
export function currentBranch(gitDir: string): string | null {
  try {
    const m = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf-8').match(/^ref:\s*refs\/heads\/(.+?)\s*$/m);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/** Watches the git dir by polling: is git mid-operation, and when did HEAD last move? */
class GitActivity {
  private lastMove = 0;
  private sigs = new Map<string, string>();
  private timer: NodeJS.Timeout | null = null;
  /** Called when HEAD itself changes (a checkout). */
  onHeadMove: () => void = () => {};

  constructor(private gitDir: string | null, private settleMs: number, pollMs: number) {
    if (!gitDir) return;
    this.poll(true);
    this.timer = setInterval(() => this.poll(false), pollMs);
    this.timer.unref();
  }

  private poll(initial: boolean) {
    if (!this.gitDir) return;
    for (const name of ['HEAD', 'ORIG_HEAD', 'FETCH_HEAD']) {
      let sig = '';
      try {
        const st = fs.statSync(path.join(this.gitDir, name));
        sig = `${st.mtimeMs}:${st.size}`;
      } catch {
        /* absent */
      }
      const moved = !initial && this.sigs.get(name) !== sig;
      this.sigs.set(name, sig);
      if (moved) {
        this.lastMove = Date.now();
        if (name === 'HEAD') this.onHeadMove();
      }
    }
    if (this.lockPresent()) this.lastMove = Date.now();
  }

  private lockPresent(): boolean {
    return !!this.gitDir && fs.existsSync(path.join(this.gitDir, 'index.lock'));
  }

  /** Milliseconds until a run may start; 0 when git is idle and settled. */
  waitMs(): number {
    if (!this.gitDir) return 0;
    this.poll(false);
    if (this.lockPresent()) return this.settleMs;
    return Math.max(0, this.lastMove + this.settleMs - Date.now());
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }
}

export async function startWatcher(opts: WatcherOptions = {}): Promise<WatcherHandle> {
  const debounceMs = opts.debounceMs ?? DEBOUNCE_MS;
  const store = opts.store ?? milvusStore;
  const embed = opts.embed ?? ollamaEmbed;

  console.log('[watch] Starting file watcher...');
  console.log(`[watch] Watching: ${CONFIG.indexDirs.join(', ')}`);

  // One writer per collection, for the life of this process.
  const releaseLock = acquireLock('codesearch watch');

  let rescanNeeded = false;
  let running: Promise<void> | null = null;
  let timer: NodeJS.Timeout | null = null;
  let closed = false;
  let idleWaiters: (() => void)[] = [];

  try {
    await store.ensure();
  } catch (err) {
    releaseLock();
    throw err;
  }

  const gitDir = findGitDir(CONFIG.workspaceRoot);
  const git = new GitActivity(gitDir, opts.gitSettleMs ?? GIT_SETTLE_MS, opts.gitPollMs ?? GIT_POLL_MS);
  if (gitDir) console.log(`[watch] Holding runs while git is busy (${gitDir}).`);
  const watchBranch = opts.watchBranch ?? CONFIG.watchBranch;
  if (watchBranch && !gitDir) console.warn(`[watch] watchBranch "${watchBranch}" ignored: ${CONFIG.workspaceRoot} is not in a git repository.`);
  else if (watchBranch) console.log(`[watch] Indexing only while HEAD is on "${watchBranch}".`);
  /** True while runs are held because HEAD is on another branch. */
  let offBranch = false;
  // Coming back to watchBranch: rescan, even if the checkout fired no file events.
  git.onHeadMove = () => {
    if (offBranch) markDirty();
  };

  const settleIdle = () => {
    if (!running && !timer && !rescanNeeded) {
      const w = idleWaiters;
      idleWaiters = [];
      w.forEach((f) => f());
    }
  };

  const schedule = (delay: number) => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(tick, delay);
  };

  const tick = () => {
    timer = null;
    if (closed || running || !rescanNeeded) {
      settleIdle();
      return; // a running run will reschedule itself when it ends
    }
    const wait = git.waitMs();
    if (wait > 0) {
      schedule(Math.min(wait, 1000));
      return;
    }
    rescanNeeded = false;
    if (watchBranch && gitDir) {
      const branch = currentBranch(gitDir);
      if (branch !== watchBranch) {
        if (!offBranch) console.log(`[watch] HEAD is on ${branch ?? 'a detached commit'}, not "${watchBranch}": not indexing until it comes back.`);
        offBranch = true;
        settleIdle();
        return;
      }
      if (offBranch) console.log(`[watch] Back on "${watchBranch}": rescanning.`);
      offBranch = false;
    }
    running = runOnce().finally(() => {
      running = null;
      if (rescanNeeded) schedule(debounceMs);
      settleIdle();
    });
  };

  const runOnce = async () => {
    const start = Date.now();
    console.log('\n[watch] Changes detected -> running incremental reindex...');
    try {
      const result = await runIndexer({
        prefix: '[watch] ',
        store,
        embed,
        lockHeld: true,
        quiet: opts.quiet,
        shouldStop: () => rescanNeeded || closed,
      });
      opts.onRun?.(result);
      const elapsed = ((Date.now() - start) / 1000).toFixed(1);
      if (result.stopped) console.log(`[watch] Run stopped after ${elapsed}s; rescanning once the tree settles.`);
    } catch (err: any) {
      console.error(`[watch] reindex failed: ${err.message}`);
    }
  };

  const markDirty = () => {
    rescanNeeded = true;
    // While a run is in flight the flag stops it at its next batch; its finally reschedules.
    if (!running) schedule(debounceMs);
  };

  const watchPaths = CONFIG.indexDirs.map((d) =>
    path.join(CONFIG.workspaceRoot, d),
  );
  const isIgnored = buildIgnoreMatcher();

  const watcher = chokidar.watch(watchPaths, {
    ignored: isIgnored,
    ignoreInitial: true,
    persistent: true,
    awaitWriteFinish: {
      stabilityThreshold: 500,
      pollInterval: 100,
    },
  });

  const ready = new Promise<void>((resolve) => watcher.once('ready', () => resolve()));

  watcher
    .on('add', (p) => {
      console.log(`[watch] + ${path.relative(CONFIG.workspaceRoot, p)}`);
      markDirty();
    })
    .on('change', (p) => {
      console.log(`[watch] ~ ${path.relative(CONFIG.workspaceRoot, p)}`);
      markDirty();
    })
    .on('unlink', (p) => {
      console.log(`[watch] - ${path.relative(CONFIG.workspaceRoot, p)}`);
      markDirty();
    })
    .on('ready', () => {
      console.log(
        '[watch] Initial scan complete. Watching for changes... (Ctrl+C to stop)',
      );
    })
    .on('error', (err) => {
      console.error('[watch] error:', err);
    });

  await ready;

  return {
    watcher,
    idle: () =>
      new Promise<void>((resolve) => {
        idleWaiters.push(resolve);
        settleIdle();
      }),
    close: async () => {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = null;
      git.stop();
      await watcher.close();
      if (running) await running;
      releaseLock();
      rescanNeeded = false;
      settleIdle();
    },
  };
}
