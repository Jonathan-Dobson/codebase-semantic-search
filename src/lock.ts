/**
 * One writer per collection. `codesearch index` holds the lock for its run; `watch`,
 * `serve:watch` and `up` hold it for the life of the process. A second writer is refused
 * with a message naming the holder, instead of embedding the same chunks twice and racing
 * on the ledger.
 *
 * The lock file records the holder's PID and its process start time. It is stale, and
 * removed, when that PID is gone or now belongs to a different process (PID reuse).
 * The lock is re-entrant within one process (`up` runs an index, then a watcher).
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { CONFIG } from './config.js';

export interface LockInfo {
  pid: number;
  /** Process start time from /proc/<pid>/stat (clock ticks since boot); null off Linux. */
  procStart: string | null;
  hostname: string;
  startedAt: string;
  command: string;
  workspaceRoot: string;
  collectionName: string;
}

export class LockHeldError extends Error {
  constructor(public readonly holder: LockInfo, public readonly lockFile: string) {
    super(
      `Another indexer is already writing to collection "${holder.collectionName}": `
        + `pid ${holder.pid} on ${holder.hostname} (${holder.command}), started ${holder.startedAt}, `
        + `workspace ${holder.workspaceRoot}.\n`
        + `Only one indexer may write to a collection at a time. If that is a watcher, it already keeps `
        + `the index up to date; stop it first if you need to run this yourself.\n`
        + `Lock file: ${lockFile}`,
    );
    this.name = 'LockHeldError';
  }
}

/** Field 22 of /proc/<pid>/stat. The command name (field 2) may hold spaces, so split after its ')'. */
export function processStartTime(pid: number): string | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return fields[19] ?? null; // fields[0] is field 3, so field 22 is fields[19]
  } catch {
    return null;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err.code === 'EPERM'; // exists, owned by someone else
  }
}

/** True when the recorded holder is certainly gone. A lock from another host is never judged stale. */
export function isStale(info: LockInfo): boolean {
  if (info.hostname !== os.hostname()) return false;
  if (!pidAlive(info.pid)) return true;
  if (info.procStart != null) {
    const now = processStartTime(info.pid);
    if (now != null && now !== info.procStart) return true; // PID reused by another process
  }
  return false;
}

export function readLock(lockFile = CONFIG.lockFile): LockInfo | null {
  try {
    return JSON.parse(fs.readFileSync(lockFile, 'utf-8')) as LockInfo;
  } catch {
    return null;
  }
}

let depth = 0;
let exitHookInstalled = false;

function release(lockFile: string): void {
  const info = readLock(lockFile);
  if (info && info.pid === process.pid && info.hostname === os.hostname()) {
    try {
      fs.unlinkSync(lockFile);
    } catch {
      /* already gone */
    }
  }
}

/**
 * Take the collection's writer lock, or throw LockHeldError. Returns a release function;
 * the lock is also released when the process exits.
 */
export function acquireLock(command: string, lockFile = CONFIG.lockFile): () => void {
  if (depth > 0) {
    depth++;
    return once(() => releaseOne(lockFile));
  }
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const info: LockInfo = {
    pid: process.pid,
    procStart: processStartTime(process.pid),
    hostname: os.hostname(),
    startedAt: new Date().toISOString(),
    command,
    workspaceRoot: CONFIG.workspaceRoot,
    collectionName: CONFIG.collectionName,
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      fs.writeSync(fd, JSON.stringify(info, null, 2));
      fs.closeSync(fd);
      depth = 1;
      installExitHook(lockFile);
      return once(() => releaseOne(lockFile));
    } catch (err: any) {
      if (err.code !== 'EEXIST') throw err;
      const holder = readLock(lockFile);
      if (holder && !isStale(holder)) throw new LockHeldError(holder, lockFile);
      if (!holder) {
        // Unreadable: maybe a writer between open and write. Give it a moment, then judge.
        const age = Date.now() - fs.statSync(lockFile).mtimeMs;
        if (age < 5000) throw new LockHeldError(unknownHolder(), lockFile);
      }
      console.warn(`Removing stale indexer lock ${lockFile}${holder ? ` (pid ${holder.pid} is gone)` : ''}.`);
      try {
        fs.unlinkSync(lockFile);
      } catch {
        /* someone else removed it */
      }
    }
  }
  throw new LockHeldError(readLock(lockFile) ?? unknownHolder(), lockFile);
}

function unknownHolder(): LockInfo {
  return {
    pid: -1, procStart: null, hostname: 'unknown', startedAt: 'unknown', command: 'unknown',
    workspaceRoot: 'unknown', collectionName: CONFIG.collectionName,
  };
}

function releaseOne(lockFile: string): void {
  if (depth === 0) return;
  depth--;
  if (depth === 0) release(lockFile);
}

function once(fn: () => void): () => void {
  let done = false;
  return () => {
    if (!done) {
      done = true;
      fn();
    }
  };
}

function installExitHook(lockFile: string): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', () => {
    if (depth > 0) release(lockFile);
  });
  // Node's default for these signals skips 'exit' handlers. Only step in when nobody else
  // handles them; a kill -9 leaves a lock behind that the next writer finds stale.
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    if (process.listenerCount(sig) === 0) {
      process.once(sig, () => {
        if (depth > 0) release(lockFile);
        process.exit(sig === 'SIGINT' ? 130 : 143);
      });
    }
  }
}
