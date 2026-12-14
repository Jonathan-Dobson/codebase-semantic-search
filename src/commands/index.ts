import { runIndexer } from '../indexer.js';
import { LockHeldError } from '../lock.js';
import { readTrack, pauseReason, recordIndexedCommit } from '../track.js';
import { headCommit } from '../git.js';
import { CONFIG } from '../config.js';

interface IndexOptions {
  full?: boolean;
  dryRun?: boolean;
  /** commander sets this false for --no-cache. */
  cache?: boolean;
  /** Index even though HEAD is off the tracked branch. */
  anyBranch?: boolean;
}

export async function indexCommand(opts: IndexOptions): Promise<void> {
  const tracked = readTrack();
  const pause = tracked ? pauseReason(tracked.branch) : null;
  if (tracked && pause && !opts.anyBranch && !opts.dryRun) {
    // The collection reflects the tracked branch; indexing another tree would mix the two.
    console.error(
      `codesearch index: collection "${CONFIG.collectionName}" tracks ${tracked.branch}, but ${pause}. `
        + `Check out ${tracked.branch} first, or pass --any-branch to index this tree anyway.`,
    );
    process.exit(1);
  }
  const commit = headCommit(CONFIG.workspaceRoot);
  try {
    const result = await runIndexer({
      full: opts.full,
      dryRun: opts.dryRun,
      ...(opts.cache === false ? { cache: null } : {}),
    });
    if (tracked && !pause && !opts.dryRun && !result.stopped) recordIndexedCommit(commit);
  } catch (err) {
    if (err instanceof LockHeldError) {
      // Not a crash: another indexer owns this collection. Say so plainly and embed nothing.
      console.error(`codesearch index: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
}
