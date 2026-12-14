/**
 * The little git the indexer needs: where the git dir is, which branch HEAD names, whether
 * git is in the middle of something (a rebase, merge, cherry-pick, revert or bisect), the
 * commit HEAD points at, and a branch's files when it isn't checked out (for `track`'s
 * estimate). Reads the git dir's files directly where it can; shells out to `git` otherwise.
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

/**
 * The git dir for a folder: `.git` itself, or for a worktree (where `.git` is a file saying
 * `gitdir: ...`) the worktree's own git dir, which is where its index.lock and HEAD live.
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

/** Files git leaves in the git dir while an operation is unfinished, and what each means. */
const IN_PROGRESS: [string, string][] = [
  ['rebase-merge', 'a rebase'],
  ['rebase-apply', 'a rebase'],
  ['MERGE_HEAD', 'a merge'],
  ['CHERRY_PICK_HEAD', 'a cherry-pick'],
  ['REVERT_HEAD', 'a revert'],
  ['BISECT_LOG', 'a bisect'],
];

/** What git is in the middle of ("a rebase", "a merge", ...), or null. */
export function operationInProgress(gitDir: string): string | null {
  for (const [name, what] of IN_PROGRESS) {
    if (fs.existsSync(path.join(gitDir, name))) return what;
  }
  return null;
}

function git(cwd: string, args: string[], input?: string | Buffer): Buffer {
  return execFileSync('git', args, { cwd, input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 1024 * 1024 * 1024 });
}

/** The commit HEAD points at, or null (no git, no commits yet). */
export function headCommit(cwd: string): string | null {
  try {
    return git(cwd, ['rev-parse', '--verify', '-q', 'HEAD']).toString().trim() || null;
  } catch {
    return null;
  }
}

/** The commit a local branch points at, or null when there is no such branch. */
export function branchCommit(cwd: string, branch: string): string | null {
  try {
    return git(cwd, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`]).toString().trim() || null;
  } catch {
    return null;
  }
}

/** Every file in a commit's tree under `paths`, with its blob id. Paths are relative to `cwd`. */
export function treeFiles(cwd: string, rev: string, paths: string[]): { path: string; blob: string }[] {
  if (paths.length === 0) return [];
  // --full-tree + relative paths would differ when cwd is a subfolder; use ls-tree from cwd.
  const out = git(cwd, ['ls-tree', '-r', '-z', rev, '--', ...paths]).toString();
  const files: { path: string; blob: string }[] = [];
  for (const rec of out.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    const [, type, blob] = rec.slice(0, tab).split(' ');
    if (type === 'blob') files.push({ path: rec.slice(tab + 1), blob });
  }
  return files;
}

/** The text of each blob, in order, read with one `git cat-file --batch`. */
export function readBlobs(cwd: string, blobs: string[]): string[] {
  if (blobs.length === 0) return [];
  const out = git(cwd, ['cat-file', '--batch'], blobs.join('\n') + '\n');
  const texts: string[] = [];
  let pos = 0;
  for (let i = 0; i < blobs.length; i++) {
    const nl = out.indexOf(10, pos);
    const header = out.subarray(pos, nl).toString();
    const size = Number(header.split(' ')[2]);
    if (!Number.isFinite(size)) {
      texts.push(''); // "<id> missing"
      pos = nl + 1;
      continue;
    }
    texts.push(out.subarray(nl + 1, nl + 1 + size).toString('utf-8'));
    pos = nl + 1 + size + 1; // content, then a newline
  }
  return texts;
}
