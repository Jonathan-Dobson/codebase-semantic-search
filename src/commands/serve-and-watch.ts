import { startServer, type ServerHooks } from '../search-server.js';
import { startWatcher } from '../watcher.js';

export async function serveAndWatchCommand(): Promise<void> {
  // The server starts first, so search is up while the watcher catches up; POST /catch-up
  // answers 409 until the watcher is ready.
  const hooks: ServerHooks = {};
  await startServer(hooks);
  const watcher = await startWatcher();
  hooks.catchUp = () => watcher.catchUp();
  process.stdin.resume();
}
