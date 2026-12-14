import { runTrack, clearTrack, describeTracking, TrackError } from '../track.js';
import { LockHeldError } from '../lock.js';
import { ModelMismatchError } from '../model.js';

export async function trackCommand(branch: string, opts: { yes?: boolean; index?: boolean }): Promise<void> {
  try {
    await runTrack({ branch, yes: opts.yes, noIndex: opts.index === false });
  } catch (err) {
    if (err instanceof TrackError || err instanceof LockHeldError || err instanceof ModelMismatchError) {
      console.error(`codesearch track: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
}

export async function untrackCommand(): Promise<void> {
  const was = clearTrack();
  if (!was) {
    console.log('No branch was tracked.');
    return;
  }
  console.log(`Stopped tracking ${was.branch}. The collection is left as it is (it reflected: ${describeTracking(was)}).`);
  console.log('A running watcher no longer reindexes on file changes.');
}
