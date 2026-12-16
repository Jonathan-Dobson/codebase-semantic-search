/**
 * File watcher: keeps the index in step with the working tree.
 *
 * Every file event sets one "rescan needed" flag; a run scans the whole tree, so one flag is
 * enough however many events arrive. Runs are held back while git is busy: no run starts while
 * the git dir has an `index.lock`, or until HEAD (and ORIG_HEAD/FETCH_HEAD) have been still for
 * GIT_SETTLE_MS. If the flag is set again while a run is embedding, the run saves its progress
 * and stops at its next batch, and a fresh scan follows once things settle.
 *
 * Branch tracking (track.ts): the watcher indexes only for the branch chosen with
 * `codesearch track`. With none tracked, file changes are not indexed at all. While HEAD is
 * off the tracked branch (another branch, detached, or mid-rebase/merge/cherry-pick/revert/
 * bisect) it pauses, stopping a run in flight at its next batch; when HEAD comes back, or a
 * branch is newly tracked, it runs one incremental catch-up.
 *
 * Catch-up on start: once the watcher is ready it runs one incremental index, under the same
 * rules (held while git is busy, skipped when no branch is tracked, deferred while paused).
 * Files that changed while no watcher ran (a pull before a reboot, an index run at boot that
 * failed) are picked up without a separate `codesearch index`, which the watcher's writer lock
 * would refuse anyway. With nothing changed the run hashes nothing and embeds nothing.
 */
import chokidar, { type FSWatcher } from 'chokidar';
import fs from 'fs';
import path from 'path';
import ignore from 'ignore';
import { CONFIG } from './config.js';
import { STATE_FILE_PATTERN } from './walker.js';
import { runIndexer, milvusStore, ollamaEmbed, type IndexStore, type EmbedFn, type IndexResult } from './indexer.js';
import { acquireLock } from './lock.js';
import { findGitDir, headCommit } from './git.js';
import { readTrack, pauseReason, recordIndexedCommit } from './track.js';

export { findGitDir, currentBranch } from './git.js';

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
  /** Run one incremental index once the watcher is ready. Default true. */
  catchUpOnStart?: boolean;
}

export interface WatcherHandle {
  watcher: FSWatcher;
  /** Stop watching and release the writer lock. Waits for an in-flight run to stop. */
  close(): Promise<void>;
  /** Resolves when no run is in flight or pending. */
  idle(): Promise<void>;
  /** Ask for one incremental catch-up run, as on start. Says whether it was queued, and why not. */
  catchUp(): CatchUpResult;
}

export interface CatchUpResult {
  queued: boolean;
  /** Why not, when not queued: no branch tracked, or why indexing is paused. */
  reason?: string;
  /** The tracked branch, when there is one. */
  branch?: string;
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

/** Watches the git dir by polling: is git mid-operation, and when did HEAD last move? */
class GitActivity {
  private lastMove = 0;
  private sigs = new Map<string, string>();
  private timer: NodeJS.Timeout | null = null;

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
      if (!initial && this.sigs.get(name) !== sig) this.lastMove = Date.now();
      this.sigs.set(name, sig);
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
  /** Why the next run happens, for its log line. */
  let reason = 'Changes detected';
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
  if (CONFIG.legacyWatchBranch) {
    console.warn(
      `[watch] watchBranch ("${CONFIG.legacyWatchBranch}") is no longer used. Choose the branch on this machine with`
        + ` \`codesearch track ${CONFIG.legacyWatchBranch}\` and remove watchBranch from .codesearchrc.json.`,
    );
  }

  /** null: no branch tracked. Otherwise the branch, and why indexing waits (null = it doesn't). */
  const tracking = (): { branch: string; pause: string | null } | null => {
    const t = readTrack();
    return t ? { branch: t.branch, pause: pauseReason(t.branch, gitDir) } : null;
  };
  const describe = (t: ReturnType<typeof tracking>) =>
    !t
      ? 'No branch tracked: file changes are not indexed. Run `codesearch track <branch>` to choose one.'
      : t.pause
        ? `Paused: ${t.pause}. Catching up when HEAD is back on ${t.branch}.`
        : `Tracking ${t.branch}: indexing changes.`;
  // Poll the tracking choice and HEAD. When either changes (HEAD left or came back, a branch
  // was tracked or untracked), rescan: that stops a run in flight, and on return catches up.
  let trackSig = JSON.stringify(tracking());
  console.log(`[watch] ${describe(tracking())}`);
  const trackTimer = setInterval(() => {
    const t = tracking();
    const sig = JSON.stringify(t);
    if (sig === trackSig) return;
    trackSig = sig;
    console.log(`[watch] ${describe(t)}`);
    markDirty();
  }, opts.gitPollMs ?? GIT_POLL_MS);
  trackTimer.unref();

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
    const t = tracking();
    if (!t || t.pause) {
      settleIdle(); // untracked or paused: drop the flag; coming back is a tracking change
      return;
    }
    running = runOnce().finally(() => {
      running = null;
      if (rescanNeeded) schedule(debounceMs);
      settleIdle();
    });
  };

  const runOnce = async () => {
    const start = Date.now();
    console.log(`\n[watch] ${reason} -> running incremental reindex...`);
    reason = 'Changes detected';
    const commit = headCommit(CONFIG.workspaceRoot);
    try {
      const result = await runIndexer({
        prefix: '[watch] ',
        store,
        embed,
        lockHeld: true,
        quiet: opts.quiet,
        shouldStop: () => rescanNeeded || closed || tracking()?.pause !== null,
      });
      if (!result.stopped) recordIndexedCommit(commit);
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

  if (opts.catchUpOnStart ?? true) {
    const t = tracking();
    if (t && !t.pause) {
      reason = 'Catching up on start';
      markDirty();
    } else if (t) {
      console.log(`[watch] Catch-up on start deferred: ${t.pause}.`);
    }
    // Untracked: nothing to catch up; describe() has already said why.
  }

  return {
    watcher,
    catchUp: () => {
      if (closed) return { queued: false, reason: 'the watcher is stopping' };
      const t = tracking();
      if (!t) return { queued: false, reason: 'no branch tracked: run `codesearch track <branch>`' };
      // Paused: the tracking poll already catches up when HEAD is back on the branch.
      if (t.pause) return { queued: false, reason: `paused: ${t.pause}; it catches up when HEAD is back on ${t.branch}`, branch: t.branch };
      reason = 'Catch-up requested';
      console.log('[watch] Catch-up requested.');
      markDirty();
      return { queued: true, branch: t.branch };
    },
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
      clearInterval(trackTimer);
      await watcher.close();
      if (running) await running;
      releaseLock();
      rescanNeeded = false;
      settleIdle();
    },
  };
}
