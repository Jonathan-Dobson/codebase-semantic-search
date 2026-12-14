import { runIndexer } from '../indexer.js';
import { LockHeldError } from '../lock.js';

interface IndexOptions {
  full?: boolean;
  dryRun?: boolean;
  /** commander sets this false for --no-cache. */
  cache?: boolean;
}

export async function indexCommand(opts: IndexOptions): Promise<void> {
  try {
    await runIndexer({
      full: opts.full,
      dryRun: opts.dryRun,
      ...(opts.cache === false ? { cache: null } : {}),
    });
  } catch (err) {
    if (err instanceof LockHeldError) {
      // Not a crash: another indexer owns this collection. Say so plainly and embed nothing.
      console.error(`codesearch index: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
}
