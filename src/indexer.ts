/**
 * Reusable indexing library. Used by:
 *   - `codesearch index`        (one-shot incremental)
 *   - `codesearch index --full` (drop + rebuild)
 *   - `watcher.ts`              (event-driven incremental)
 *
 * Same logic, three callers. How a run works (0.5.0, issue #9):
 *   1. Scan: walk the tree and compare each file with the ledger by contents (mtime + size are
 *      only a pre-check). Files whose contents didn't change are not embedded.
 *   2. Remove the chunks of files that no longer exist.
 *   3. Embed changed files in batches. Each file is read, hashed and chunked just before its
 *      batch; a file that changed again since the scan is skipped (the next run takes it).
 *   4. Replace one file at a time: insert its new chunks, then delete its old ones, so a search
 *      never finds the file missing.
 *   5. Save the ledger after every batch (temp file + rename), so an interrupted run resumes.
 *   6. Between batches, stop if the caller says the tree has moved on (the watcher does).
 *
 * Each row records its file's content hash (`file_hash`, collections from 0.8.0), so the
 * collection is the record of what's indexed: a missing ledger is rebuilt from it.
 *
 * Every chunk is looked up in the embedding cache (embed-cache.ts) first; only text the cache
 * hasn't seen with this model and prefix is sent to the model, and its vectors are cached.
 */
import fs from 'fs';
import path from 'path';
import { CONFIG } from './config.js';
import {
  walkFiles,
  loadIndexState,
  saveIndexState,
  getChangedFiles,
  hashContent,
  emptyState,
  type ChangedFile,
  type IndexState,
} from './walker.js';
import { chunkFile, type Chunk } from './chunker.js';
import { embedBatch } from './embedder.js';
import {
  ensureCollection,
  upsertChunks,
  deleteByFilePaths,
  deleteByIds,
  idsForFile,
  dropCollection,
  countRows,
  getCollectionStats,
  hasFileHashField,
  fileRecords,
} from './milvus.js';
import { acquireLock } from './lock.js';
import { openEmbedCache, type EmbedCache, type CacheSettings } from './embed-cache.js';

/** Chunks per embed batch. A batch holds whole files, so it can run over for a large file. */
export const EMBED_BATCH = 20;

/** What the indexer needs from the vector store; tests pass an in-memory fake. */
export interface IndexStore {
  ensure(): Promise<void>;
  drop(): Promise<void>;
  count(): Promise<number>;
  idsForFile(filePath: string): Promise<string[]>;
  /** Store chunks; `fileHash` is the content hash of the file they came from. */
  upsert(chunks: Chunk[], embeddings: number[][], fileHash?: string): Promise<void>;
  deleteIds(ids: string[]): Promise<void>;
  deleteFiles(filePaths: string[]): Promise<void>;
  /** Whether rows record their file's hash (collections made before 0.8.0 don't). */
  hasFileHash(): Promise<boolean>;
  /** Every file with chunks in the collection, and the distinct file hashes of those chunks. */
  fileRecords(): Promise<Map<string, (string | null)[]>>;
}

export const milvusStore: IndexStore = {
  ensure: ensureCollection,
  drop: dropCollection,
  count: countRows,
  idsForFile,
  upsert: upsertChunks,
  deleteIds: deleteByIds,
  deleteFiles: deleteByFilePaths,
  hasFileHash: hasFileHashField,
  fileRecords,
};

export type EmbedFn = (texts: string[]) => Promise<(number[] | null)[]>;

export const ollamaEmbed: EmbedFn = (texts) => embedBatch(texts, EMBED_BATCH);

export interface IndexOptions {
  full?: boolean;
  dryRun?: boolean;
  onProgress?: (msg: string) => void;
  /** Checked between batches; when it returns true the run saves its progress and stops. */
  shouldStop?: () => boolean;
  /** Log prefix, e.g. '[watch] '. */
  prefix?: string;
  store?: IndexStore;
  embed?: EmbedFn;
  /** No console output (tests). */
  quiet?: boolean;
  /** Skip taking the writer lock (the caller already holds it, e.g. the watcher). */
  lockHeld?: boolean;
  /**
   * The embedding cache. Omitted: open CONFIG.cacheFile for this run (unless
   * embeddingCache is false). null: embed everything, cache nothing.
   */
  cache?: EmbedCache | null;
}

export interface IndexResult {
  filesScanned: number;
  /** Files the scan read and hashed because mtime or size differed from the ledger. */
  filesHashed: number;
  filesChanged: number;
  filesIndexed: number;
  filesRemoved: number;
  /** Files skipped because they changed again between the scan and their batch. */
  filesSkipped: number;
  /** Chunks written to the collection (from the cache or the model). */
  chunksStored: number;
  /** Of those, chunks whose vectors came from the embedding cache. */
  chunksCached: number;
  /** Chunks sent to the model (cache misses). */
  chunksEmbedded: number;
  /** True when shouldStop ended the run early. */
  stopped: boolean;
}

export async function runIndexer(opts: IndexOptions = {}): Promise<IndexResult> {
  const release = opts.lockHeld || opts.dryRun ? () => {} : acquireLock(opts.full ? 'codesearch index --full' : 'codesearch index');
  try {
    return await indexOnce(opts);
  } finally {
    release();
  }
}

async function indexOnce(opts: IndexOptions): Promise<IndexResult> {
  const ownCache = opts.cache === undefined && !opts.dryRun && CONFIG.embeddingCache;
  const cache = ownCache
    ? await openEmbedCache(CONFIG.cacheFile, (m) => !opts.quiet && console.warn((opts.prefix ?? '') + m))
    : opts.cache ?? null;
  try {
    return await indexWith(opts, cache);
  } finally {
    if (ownCache) cache?.close();
  }
}

async function indexWith(opts: IndexOptions, cache: EmbedCache | null): Promise<IndexResult> {
  const {
    full = false,
    dryRun = false,
    onProgress,
    shouldStop = () => false,
    prefix = '',
    store = milvusStore,
    embed = ollamaEmbed,
  } = opts;
  const startTime = Date.now();
  const log = (msg: string) => {
    if (!opts.quiet) console.log(prefix + msg);
    onProgress?.(msg);
  };
  const write = (text: string) => {
    if (!opts.quiet) process.stdout.write(text);
  };
  const result: IndexResult = {
    filesScanned: 0, filesHashed: 0, filesChanged: 0, filesIndexed: 0,
    filesRemoved: 0, filesSkipped: 0, chunksStored: 0, chunksCached: 0, chunksEmbedded: 0, stopped: false,
  };
  // What the vectors depend on besides the text; read once so a run can't mix settings.
  const cacheSettings: CacheSettings = { embeddingModel: CONFIG.embeddingModel, documentPrefix: CONFIG.documentPrefix };
  let cachedNew = 0;

  /** Vectors for `texts`: from the cache where it has them, from the model for the rest. */
  async function vectorsFor(texts: string[]): Promise<(number[] | null)[]> {
    if (!cache) {
      result.chunksEmbedded += texts.length;
      return embed(texts);
    }
    const out = cache.getMany(cacheSettings, texts);
    const missing: number[] = [];
    out.forEach((v, i) => {
      if (!v) missing.push(i);
    });
    result.chunksCached += texts.length - missing.length;
    if (missing.length > 0) {
      const missTexts = missing.map((i) => texts[i]);
      result.chunksEmbedded += missTexts.length;
      const fresh = await embed(missTexts);
      cache.putMany(cacheSettings, missTexts, fresh);
      cachedNew += fresh.filter((v) => Array.isArray(v)).length;
      missing.forEach((idx, j) => {
        out[idx] = fresh[j] ?? null;
      });
    }
    return out;
  }

  if (!prefix) log('=== Codebase Semantic Indexer ===\n');
  log('Scanning files...');
  const allFiles = await walkFiles();
  result.filesScanned = allFiles.length;

  let state: IndexState;
  let legacy = false;
  if (full) {
    state = emptyState();
  } else {
    const loaded = loadIndexState();
    state = loaded.state;
    legacy = loaded.source === 'legacy';
    if (legacy) {
      log('  Migrating the pre-0.5 ledger (.search-index-state.json) to ' + path.basename(CONFIG.stateFile));
    }
  }

  if (!dryRun) {
    if (full) {
      log('  Full reindex mode: dropping the collection.');
      await store.drop().catch(() => {});
    }
    await store.ensure();
    // A ledger describing an empty collection is wrong (the collection was dropped, or this is
    // a new collection next to an old one and the migrated ledger belongs to that one).
    if (!full && Object.keys(state.files).length > 0 && (await store.count()) === 0) {
      log('  The collection is empty, so the ledger is out of date: indexing everything.');
      state = emptyState();
    } else if (legacy) {
      state = await reconcileLegacyLedger(store, state);
    } else if (!full && Object.keys(state.files).length === 0) {
      // No ledger (deleted, corrupt, or a new worktree's first run): the collection says what's
      // indexed. Each file is then hashed once and matched against its rows' hash.
      const rebuilt = await ledgerFromCollection(store);
      if (rebuilt) {
        state = rebuilt;
        log(`  No ledger: rebuilt it from the collection (${Object.keys(rebuilt.files).length} files).`);
      }
    }
  }

  const changes = getChangedFiles(allFiles, state);
  result.filesHashed = changes.hashed;
  result.filesChanged = changes.toIndex.length;
  log(
    `  ${allFiles.length} files: ${changes.toIndex.length} changed, ${changes.toDelete.length} deleted`
      + ` (${changes.hashed} hashed, ${Object.keys(changes.touched).length} touched but unchanged).`,
  );

  if (dryRun) {
    log('DRY RUN — would index:');
    changes.toIndex.slice(0, 20).forEach((c) => log(`  + ${c.file.relativePath}`));
    if (changes.toIndex.length > 20) log(`  ... and ${changes.toIndex.length - 20} more`);
    if (changes.toDelete.length > 0) {
      log('\nWould delete chunks for:');
      changes.toDelete.slice(0, 10).forEach((p) => log(`  - ${p}`));
    }
    return result;
  }

  // Touched-but-unchanged files and removed files settle without embedding anything.
  Object.assign(state.files, changes.touched);
  if (changes.toDelete.length > 0) {
    log(`Removing chunks of ${changes.toDelete.length} deleted file(s)...`);
    await store.deleteFiles(changes.toDelete);
    for (const p of changes.toDelete) delete state.files[p];
    result.filesRemoved = changes.toDelete.length;
  }
  save(state);

  if (changes.toIndex.length === 0) {
    log('Nothing to embed. All up to date.');
    return result;
  }

  log(`Embedding ${changes.toIndex.length} file(s)...`);
  const queue = [...changes.toIndex];
  let batchNum = 0;
  while (queue.length > 0) {
    if (shouldStop()) {
      result.stopped = true;
      log(`Stopping early: the tree changed. ${queue.length} file(s) left for the next run.`);
      break;
    }
    const batch = takeBatch(queue, result, log);
    if (batch.length === 0) continue;
    batchNum++;

    const chunks = batch.flatMap((b) => b.chunks);
    const embeddings = chunks.length > 0 ? await vectorsFor(chunks.map((c) => c.content)) : [];

    let offset = 0;
    for (const item of batch) {
      const vecs = embeddings.slice(offset, offset + item.chunks.length);
      offset += item.chunks.length;
      if (vecs.some((v) => !Array.isArray(v))) {
        // Keep the old chunks and leave the ledger alone, so the next run tries again.
        if (!opts.quiet) console.warn(`${prefix}  embedding failed for part of ${item.file.relativePath}; kept its previous chunks.`);
        continue;
      }
      await replaceFile(store, item.file.relativePath, item.chunks, vecs as number[][], item.hash);
      state.files[item.file.relativePath] = { hash: item.hash, mtimeMs: item.file.mtimeMs, size: item.file.size };
      result.filesIndexed++;
      result.chunksStored += item.chunks.length;
    }
    save(state);

    const done = changes.toIndex.length - queue.length;
    write(
      `\r${prefix}  Progress: ${done}/${changes.toIndex.length} files, ${result.chunksStored} chunks`
        + `${cache ? ` (${result.chunksCached} cached)` : ''} (batch ${batchNum})`,
    );
  }
  write('\n');

  if (cache && cachedNew > 0) {
    const removed = cache.prune(CONFIG.embeddingCacheMaxMB * 1024 * 1024);
    if (removed > 0) log(`  Embedding cache over ${CONFIG.embeddingCacheMaxMB} MB: dropped ${removed} least recently used vector(s).`);
  }

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  let total = '';
  if (store === milvusStore) {
    const stats = await getCollectionStats().catch(() => null);
    if (stats) total = ` ${stats.count} total chunks in collection.`;
  }
  log(
    `Done in ${elapsed}s: stored ${result.chunksStored} chunk(s) from ${result.filesIndexed} file(s)`
      + (cache ? ` (${result.chunksCached} from the cache, ${result.chunksEmbedded} embedded)` : '')
      + `, removed ${result.filesRemoved}, skipped ${result.filesSkipped}.${total}`,
  );
  return result;

  function save(s: IndexState) {
    s.lastIndexedAt = new Date().toISOString();
    saveIndexState(s);
  }
}

interface BatchItem extends ChangedFile {
  chunks: Chunk[];
}

/**
 * Take whole files off the queue until the batch holds EMBED_BATCH chunks. Each file is read,
 * hashed and chunked here, just before it is embedded; one whose contents no longer match
 * the scan is skipped and left for the next run.
 */
function takeBatch(queue: ChangedFile[], result: IndexResult, log: (m: string) => void): BatchItem[] {
  const batch: BatchItem[] = [];
  let size = 0;
  while (queue.length > 0 && size < EMBED_BATCH) {
    const next = queue.shift()!;
    let text: string;
    try {
      text = fs.readFileSync(next.file.absolutePath, 'utf-8');
    } catch {
      result.filesSkipped++;
      continue;
    }
    if (hashContent(text) !== next.hash) {
      result.filesSkipped++;
      continue;
    }
    let chunks: Chunk[];
    try {
      chunks = chunkFile({ ...next.file, content: text });
    } catch (err: any) {
      log(`  chunking failed for ${next.file.relativePath}: ${err.message}`);
      result.filesSkipped++;
      continue;
    }
    batch.push({ ...next, chunks });
    size += chunks.length;
  }
  return batch;
}

/**
 * Swap one file's chunks without a gap: note the ids stored now, write the new chunks, then
 * delete whichever old ids the new version didn't reuse. Chunk ids are hash(path:startLine),
 * so an unmoved chunk is overwritten in place and a moved one is removed afterwards.
 */
export async function replaceFile(
  store: IndexStore,
  filePath: string,
  chunks: Chunk[],
  embeddings: number[][],
  fileHash?: string,
): Promise<void> {
  const oldIds = await store.idsForFile(filePath);
  if (chunks.length > 0) await store.upsert(chunks, embeddings, fileHash);
  const keep = new Set(chunks.map((c) => c.id));
  await store.deleteIds(oldIds.filter((id) => !keep.has(id)));
}

/**
 * A ledger rebuilt from the collection's rows: each file's hash, with mtime and size unknown
 * (so the next scan hashes every file once and matches it). Null when the collection is empty
 * or its rows don't record hashes (made before 0.8.0), or when a file's rows carry mixed or
 * missing hashes (that file is left out, so it is indexed again).
 */
export async function ledgerFromCollection(store: IndexStore): Promise<IndexState | null> {
  if (!(await store.hasFileHash().catch(() => false))) return null;
  const records = await store.fileRecords();
  if (records.size === 0) return null;
  const state = emptyState();
  for (const [p, hashes] of records) {
    if (hashes.length === 1 && hashes[0]) state.files[p] = { hash: hashes[0], mtimeMs: -1, size: -1 };
  }
  return state;
}

/**
 * The pre-0.5 ledger was shared by every collection, so it may describe another one. Trusting it
 * for a collection that is only part-filled would skip, for good, every file it lists that this
 * collection lacks. Rows with file hashes say what is indexed, so they replace it; without
 * hashes, only its records of files that have rows are kept.
 */
export async function reconcileLegacyLedger(store: IndexStore, state: IndexState): Promise<IndexState> {
  const rebuilt = await ledgerFromCollection(store);
  if (rebuilt) return rebuilt;
  const records = await store.fileRecords();
  return { ...state, files: Object.fromEntries(Object.entries(state.files).filter(([p]) => records.has(p))) };
}
