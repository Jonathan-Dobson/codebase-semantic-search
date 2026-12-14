#!/usr/bin/env node
/**
 * CLI entry point for the codebase-semantic-search package.
 *
 * Subcommands:
 *   init            Scaffold .codesearchrc.json + agent file snippets + docker-compose
 *   doctor          Check prerequisites (Ollama, Milvus, embedding model)
 *   index [--full]  Reindex the codebase (incremental by default)
 *   serve           HTTP search server on CONFIG.searchPort
 *   watch           File watcher — keeps the index in sync, no HTTP
 *   serve:watch     HTTP search server + file watcher in one process
 *   mcp             stdio MCP server (for agents that speak MCP); --http for one shared server
 *   status          Show collection stats and config summary
 *   cache           Embedding cache: stats, prune, clear
 *   track <branch>  Choose the one branch the watcher keeps indexed (asks first; --yes)
 *   untrack         Stop the watcher reindexing on file changes
 */
import { Command } from 'commander';
import { initCommand } from './commands/init.js';
import { indexCommand } from './commands/index.js';
import { serveCommand } from './commands/serve.js';
import { watchCommand } from './commands/watch.js';
import { serveAndWatchCommand } from './commands/serve-and-watch.js';
import { mcpCommand } from './commands/mcp.js';
import { statusCommand } from './commands/status.js';
import { doctorCommand } from './commands/doctor.js';
import { upCommand } from './commands/up.js';
import { downCommand } from './commands/down.js';
import { trackCommand, untrackCommand } from './commands/track.js';
import { cacheStatsCommand, cachePruneCommand, cacheClearCommand, cacheSeedCommand } from './commands/cache.js';
import { version } from './version.js';
import { nodeSupported, unsupportedNodeMessage } from './node-version.js';

// Refuse an unsupported Node up front, with a message, rather than failing later in an
// obscure way (for example when the embedding cache loads node:sqlite).
if (!nodeSupported(process.version)) {
  console.error(unsupportedNodeMessage(process.version, process.execPath));
  process.exit(1);
}

const program = new Command();

program
  .name('codesearch')
  .description(
    'Local semantic search engine for any codebase. Reuses Ollama embeddings + Milvus vector storage. Exposes a typed MCP tool for agents and a curl-friendly HTTP API for humans.',
  )
  .version(version);

program
  .command('init')
  .description(
    'Scaffold .codesearchrc.json + agent file snippets + docker-compose into the current project',
  )
  .option('-f, --force', 'overwrite existing .codesearchrc.json')
  .option('--no-agent-files', 'skip writing agent file snippets')
  .option('--no-docker', 'skip copying docker-compose.search.yml')
  .option(
    '--port <n>',
    'override Milvus gRPC port (default 19530). Use this to run multiple codebases in parallel on the same machine.',
    (v) => parseInt(v, 10),
  )
  .option(
    '--search-port <n>',
    'override the Express HTTP API port (default 7700)',
    (v) => parseInt(v, 10),
  )
  .action(initCommand);

program
  .command('doctor')
  .description(
    'Check prerequisites: Ollama running, Milvus running, embedding model pulled',
  )
  .action(doctorCommand);

program
  .command('index')
  .description(
    'Reindex the codebase. Incremental by default; pass --full to drop and rebuild',
  )
  .option('--full', 'drop the collection and rebuild from scratch')
  .option('--dry-run', 'show what would change without writing')
  .option('--no-cache', 'embed every chunk with the model, ignoring and not filling the embedding cache')
  .option('--any-branch', 'index even though HEAD is not on the tracked branch')
  .action(indexCommand);

program
  .command('track <branch>')
  .description(
    'Choose the one branch this collection reflects. Shows what it would cost (files, chunks, cache hits, embeds) and asks first. The watcher indexes only while HEAD is on it. Per machine, not in .codesearchrc.json.',
  )
  .option('-y, --yes', 'do not ask (scripts)')
  .option('--no-index', 'record the choice only; do not index now')
  .action(trackCommand);

program
  .command('untrack')
  .description('Stop tracking a branch: the watcher no longer reindexes on file changes. The collection is left as it is.')
  .action(untrackCommand);

program
  .command('serve')
  .description(
    `Start the HTTP search server on CONFIG.searchPort (default 7700). Agents and humans can hit POST /search.`,
  )
  .action(serveCommand);

program
  .command('watch')
  .description(
    'Run the file watcher only — keeps the index in sync as the codebase changes. No HTTP server.',
  )
  .action(watchCommand);

program
  .command('serve:watch')
  .description(
    'HTTP search server + file watcher in one process. The dev loop.',
  )
  .action(serveAndWatchCommand);

program
  .command('mcp')
  .description(
    'Start the stdio MCP server. Agents that speak MCP (Claude Code, Copilot, etc.) call this via the MCP transport.',
  )
  .option(
    '--http [port]',
    'Serve MCP over Streamable HTTP on 127.0.0.1 instead of stdio: one process for every agent session (default port: CONFIG.mcpPort, 7701)',
  )
  .action(mcpCommand);

program
  .command('status')
  .description('Show collection stats, chunk count, and current config')
  .option('--verify', 'check the collection, the ledger and the files agree; exits 1 on drift')
  .option('--fix', 'with --verify: repair drift (remove orphaned rows, re-index drifted files)')
  .action(statusCommand);

program
  .command('up')
  .description(
    'One-shot bootstrap: init (if needed) → start Milvus → pull embedding model → run initial reindex (if empty) → start dev loop (HTTP + watcher). Idempotent — safe to re-run.',
  )
  .option(
    '--port <n>',
    'Milvus port offset (forwarded to init if .codesearchrc.json is missing)',
    (v) => parseInt(v, 10),
  )
  .option('--no-index', 'skip the initial reindex step')
  .option('--no-serve', 'stop after bootstrap; do not start the dev loop')
  .action(upCommand);

program
  .command('down')
  .description(
    'Stop Milvus (docker compose down). Volumes are preserved — your index stays. Use `docker compose down -v` separately to also remove volumes.',
  )
  .action(downCommand);

const cache = program
  .command('cache')
  .description('The embedding cache: vectors already computed, so the same text is never embedded twice');
cache.command('stats').description('Show where the cache is, how many vectors it holds, and for which models').action(cacheStatsCommand);
cache
  .command('prune')
  .description('Remove the least recently used vectors until the cache fits a size, and shrink the file')
  .option('--max-mb <n>', 'size to prune to, in MB (default: embeddingCacheMaxMB, 2048)', (v) => Number(v))
  .action(cachePruneCommand);
cache
  .command('seed')
  .description('Copy the vectors already in the collection into the cache, so a rebuild (index --full) embeds nothing it has')
  .action(cacheSeedCommand);
cache.command('clear').description('Remove every vector from this collection\'s cache').action(cacheClearCommand);

program.parseAsync().catch((err) => {
  console.error('codesearch: fatal:', err.message);
  process.exit(1);
});
