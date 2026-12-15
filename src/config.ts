import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { defaultPrefixes, type ModelSettings } from './model.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Resolve the project root (where .codesearchrc.json lives, if any).
// CLI is at <projectRoot>/.codesearchrc.json's dir, or dist/cli.js's grandparent.
function findProjectRoot(): string {
  // Walk up from cwd until we find a .codesearchrc.json or hit /
  let dir = process.cwd();
  while (true) {
    if (fs.existsSync(path.join(dir, '.codesearchrc.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return process.cwd();
    dir = parent;
  }
}

const DEFAULTS = {
  indexDirs: ['src', 'server/src', 'docs', 'wiki'],
  excludePatterns: [
    'node_modules',
    '.next',
    'dist',
    'build',
    'coverage',
    '*.lock',
    '*.map',
    '*.min.js',
    '*.min.css',
    'uploads',
    '.git',
    '__pycache__',
    '*.png',
    '*.jpg',
    '*.jpeg',
    '*.gif',
    '*.svg',
    '*.ico',
    '*.woff',
    '*.woff2',
    '*.ttf',
    '*.eot',
    '*.mp4',
    '*.webm',
    '*.pdf',
    '*.xlsx',
    '*.xls',
    '*.zip',
    '*.tar.gz',
    '*.DS_Store',
    'package-lock.json',
  ],
  ollamaHost: 'http://127.0.0.1:11434',
  embeddingModel: 'nomic-embed-text',
  embeddingDimensions: 768,
  /**
   * Put in front of every chunk before it is embedded, and in front of every query. Empty
   * here means "use the model's default" (see MODEL_PREFIXES in model.ts); set them in the rc
   * file or EMBEDDING_DOCUMENT_PREFIX / EMBEDDING_QUERY_PREFIX to override.
   */
  documentPrefix: '' as string,
  queryPrefix: '' as string,
  /**
   * Score bands for the search page and stats, `{ "strong": 0.65, "check": 0.5 }`. Unset means
   * the bands of the model the collection was built with (MODEL_SCORE_BANDS in model.ts).
   */
  scoreBands: undefined as { strong: number; check: number } | undefined,
  milvusHost: '127.0.0.1',
  milvusPort: 19530,
  collectionName: 'codebase_chunks',
  searchPort: 7700,
  /**
   * Address the HTTP server (`codesearch serve`) listens on. Loopback only by default: the
   * server reads files under the workspace root (`/read`) and serves a search page. Set
   * SEARCH_HOST (or `searchHost`) to another address only if you really need to reach it
   * from elsewhere; requests must still name a loopback host or this one (see search-server.ts).
   */
  searchHost: '127.0.0.1',
  /** Port for `codesearch mcp --http` (MCP over Streamable HTTP). */
  mcpPort: 7701,
  maxChunkTokens: 800,
  chunkOverlapLines: 5,
  mcpServerName: 'codebase-semantic-search',
  /**
   * Path patterns searches leave out unless a request passes `ignore`
   * (see ignore.ts). Empty: search everything.
   */
  searchIgnore: [] as string[],
  /**
   * Paths that count as docs for the `scope` search parameter. Empty: use
   * searchIgnore. See search-run.ts.
   */
  docsPaths: [] as string[],
  /**
   * Scope for a search that passes neither `scope` nor `ignore`: "code",
   * "docs" or "both". Empty: behave as before scope existed (searchIgnore).
   */
  defaultScope: '' as string,
  /** Status labels for outdated material (see status.ts). */
  statusRules: {} as Record<string, unknown>,
  /**
   * Keep every vector computed in an SQLite cache outside the project, so the same text is
   * never embedded twice (see embed-cache.ts). false turns it off.
   */
  embeddingCache: true as boolean,
  /** Size cap for the embedding cache, in MB; least recently used vectors go first. */
  embeddingCacheMaxMB: 2048,
};

export type Config = typeof DEFAULTS & {
  workspaceRoot: string;
  /** This collection's ledger: `.search-index-state.<collectionName>.json` at the project root. */
  stateFile: string;
  /** The pre-0.5 ledger, shared by every collection. Read once as a migration, never written. */
  legacyStateFile: string;
  /** Where the single-writer lock for this collection lives (see lock.ts). */
  lockFile: string;
  /** This collection's embedding cache (see embed-cache.ts). */
  cacheFile: string;
  /**
   * Which branch this collection tracks, and the commit it reflects (see track.ts). Per
   * machine, outside the project: choosing a branch is a deliberate act, not committed config.
   */
  trackFile: string;
  /** Set when the rc file or env still has the pre-0.7 `watchBranch` (no longer used). */
  legacyWatchBranch: string;
};

/** Ledger file name for a collection. Milvus collection names are [A-Za-z0-9_] already. */
export function stateFileName(collectionName: string): string {
  return `.search-index-state.${collectionName.replace(/[^A-Za-z0-9_-]/g, '_')}.json`;
}

/**
 * The lock is keyed by Milvus address + collection, not by project root: every worktree of a
 * project writes to the same collection, so they must share one lock. CODESEARCH_LOCK_DIR
 * overrides the folder (tests use it).
 */
function collectionKey(milvusHost: string, milvusPort: number, collectionName: string): string {
  return `${milvusHost}_${milvusPort}_${collectionName}`.replace(/[^A-Za-z0-9_.-]/g, '_');
}

function stateRoot(): string {
  return path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'codesearch');
}

function lockFilePath(milvusHost: string, milvusPort: number, collectionName: string): string {
  const dir = process.env.CODESEARCH_LOCK_DIR || path.join(stateRoot(), 'locks');
  return path.join(dir, `${collectionKey(milvusHost, milvusPort, collectionName)}.lock`);
}

/**
 * The tracking file is keyed like the lock: one collection reflects one branch, whichever
 * worktree indexes it. CODESEARCH_TRACK_DIR overrides the folder (tests use it).
 */
function trackFilePath(milvusHost: string, milvusPort: number, collectionName: string): string {
  const dir = process.env.CODESEARCH_TRACK_DIR || path.join(stateRoot(), 'tracking');
  return path.join(dir, `${collectionKey(milvusHost, milvusPort, collectionName)}.json`);
}

/**
 * The embedding cache is keyed by collection only: vectors don't depend on which Milvus holds
 * them, and every worktree of a project shares the file. CODESEARCH_CACHE_DIR overrides the
 * folder (tests use it); otherwise `$XDG_DATA_HOME/codesearch/cache` (~/.local/share/...).
 */
function cacheFilePath(collectionName: string): string {
  const dir = process.env.CODESEARCH_CACHE_DIR
    || path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'codesearch', 'cache');
  return path.join(dir, `${collectionName.replace(/[^A-Za-z0-9_.-]/g, '_')}.db`);
}

function loadRcFile(projectRoot: string): Partial<Config> {
  const rcPath = path.join(projectRoot, '.codesearchrc.json');
  if (!fs.existsSync(rcPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(rcPath, 'utf-8'));
  } catch (err: any) {
    throw new Error(`Failed to parse ${rcPath}: ${err.message}`);
  }
}

function buildConfig(): Config {
  const projectRoot = findProjectRoot();
  const rc = loadRcFile(projectRoot);

  // Env vars override rc file
  const env = process.env;

  const workspaceRoot = path.resolve(projectRoot, rc.workspaceRoot ?? '.');
  // State lives at the project root, NOT inside node_modules — any
  // `npm install` of this package would otherwise wipe the indexer's
  // mtime ledger and silently degrade incremental mode to a full reindex.
  // See 0.2.4 fix: root-scoped state survives reinstalls.
  // One ledger per collection (0.5.0): two collections built from one project (say, one per
  // embedding model) must not share a record of what is indexed.
  const collectionName = rc.collectionName ?? DEFAULTS.collectionName;
  const stateFile = path.join(projectRoot, stateFileName(collectionName));
  const legacyStateFile = path.join(projectRoot, '.search-index-state.json');
  const milvusHost = env.MILVUS_HOST || rc.milvusHost || DEFAULTS.milvusHost;
  const milvusPort = parseInt(env.MILVUS_PORT || String(rc.milvusPort ?? DEFAULTS.milvusPort), 10);

  const embeddingModel = env.EMBEDDING_MODEL || rc.embeddingModel || DEFAULTS.embeddingModel;
  const prefixes = defaultPrefixes(embeddingModel);
  // An explicit empty string (rc or env) means "no prefix", so test for presence, not truthiness.
  const pick = (envValue: string | undefined, rcValue: string | undefined, fallback: string) =>
    envValue !== undefined ? envValue : rcValue !== undefined ? rcValue : fallback;

  return {
    ...DEFAULTS,
    ...rc,
    documentPrefix: pick(env.EMBEDDING_DOCUMENT_PREFIX, rc.documentPrefix, prefixes.documentPrefix),
    queryPrefix: pick(env.EMBEDDING_QUERY_PREFIX, rc.queryPrefix, prefixes.queryPrefix),
    embeddingDimensions: parseInt(
      env.EMBEDDING_DIMENSIONS || String(rc.embeddingDimensions ?? DEFAULTS.embeddingDimensions),
      10,
    ),
    workspaceRoot,
    stateFile,
    legacyStateFile,
    lockFile: lockFilePath(milvusHost, milvusPort, collectionName),
    cacheFile: cacheFilePath(collectionName),
    embeddingCache: env.CODESEARCH_EMBEDDING_CACHE !== undefined
      ? !['0', 'false', 'off', 'no'].includes(env.CODESEARCH_EMBEDDING_CACHE.toLowerCase())
      : rc.embeddingCache ?? DEFAULTS.embeddingCache,
    embeddingCacheMaxMB: Number(rc.embeddingCacheMaxMB ?? DEFAULTS.embeddingCacheMaxMB),
    trackFile: trackFilePath(milvusHost, milvusPort, collectionName),
    legacyWatchBranch: env.CODESEARCH_WATCH_BRANCH || (rc as { watchBranch?: string }).watchBranch || '',
    ollamaHost: env.OLLAMA_HOST || rc.ollamaHost || DEFAULTS.ollamaHost,
    embeddingModel,
    milvusHost: env.MILVUS_HOST || rc.milvusHost || DEFAULTS.milvusHost,
    milvusPort: parseInt(
      env.MILVUS_PORT || String(rc.milvusPort ?? DEFAULTS.milvusPort),
      10,
    ),
    searchPort: parseInt(
      env.SEARCH_PORT || String(rc.searchPort ?? DEFAULTS.searchPort),
      10,
    ),
    searchHost: env.SEARCH_HOST || rc.searchHost || DEFAULTS.searchHost,
    mcpPort: parseInt(
      env.MCP_PORT || String(rc.mcpPort ?? DEFAULTS.mcpPort),
      10,
    ),
  };
}

export const CONFIG: Config = buildConfig();

/** The embedding settings this process is configured with. */
export function configuredModel(config: Config = CONFIG): ModelSettings {
  return {
    embeddingModel: config.embeddingModel,
    documentPrefix: config.documentPrefix,
    queryPrefix: config.queryPrefix,
    embeddingDimensions: config.embeddingDimensions,
  };
}
