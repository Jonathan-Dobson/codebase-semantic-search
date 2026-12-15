import { MilvusClient, DataType, MetricType } from '@zilliz/milvus2-sdk-node';
import { CONFIG, configuredModel } from './config.js';
import type { Chunk } from './chunker.js';
import { buildIgnoreExpr } from './ignore.js';
import {
  compareSettings,
  legacySettings,
  ModelMismatchError,
  settingsFromCollection,
  settingsToDescription,
  settingsToProperties,
  type ModelSettings,
} from './model.js';

let client: MilvusClient;

export function getMilvusClient(): MilvusClient {
  if (!client) {
    client = new MilvusClient({
      address: `${CONFIG.milvusHost}:${CONFIG.milvusPort}`,
    });
  }
  return client;
}

export interface RecordedModel {
  settings: ModelSettings;
  /** 'collection' = recorded at creation; 'assumed' = built before 0.5.0, taken to be nomic. */
  source: 'collection' | 'assumed';
}

/** The embedding settings a collection was built with. */
export async function getRecordedModel(): Promise<RecordedModel> {
  const milvus = getMilvusClient();
  const desc: any = await milvus.describeCollection({ collection_name: CONFIG.collectionName });
  if (desc?.status?.error_code && desc.status.error_code !== 'Success') {
    throw new Error(`describeCollection failed: ${desc.status.reason || desc.status.error_code}`);
  }
  const recorded = settingsFromCollection(desc.properties, desc.schema?.description);
  if (recorded) return { settings: recorded, source: 'collection' };
  const vec = (desc.schema?.fields ?? []).find((f: any) => f.name === 'embedding');
  const dimParam = (vec?.type_params ?? []).find((p: any) => p.key === 'dim');
  const dim = Number(vec?.dim ?? dimParam?.value ?? CONFIG.embeddingDimensions);
  return { settings: legacySettings(dim), source: 'assumed' };
}

let verified: Promise<RecordedModel> | null = null;

/**
 * Throw ModelMismatchError unless the collection was built with the configured model,
 * prefixes and dimensions. Cached per process once it passes.
 */
export function verifyCollectionModel(): Promise<RecordedModel> {
  if (!verified) {
    verified = (async () => {
      const recorded = await getRecordedModel();
      const configured = configuredModel();
      if (compareSettings(recorded.settings, configured).length > 0) {
        throw new ModelMismatchError(CONFIG.collectionName, recorded.settings, configured, recorded.source === 'assumed');
      }
      return recorded;
    })();
    verified.catch(() => {
      verified = null;
    });
  }
  return verified;
}

/**
 * Create the collection if it doesn't exist, recording the embedding settings on it; if it
 * does exist, refuse (ModelMismatchError) when it was built with different settings.
 */
export async function ensureCollection(): Promise<void> {
  const milvus = getMilvusClient();
  const collectionName = CONFIG.collectionName;

  const hasCollection = await milvus.hasCollection({ collection_name: collectionName });

  if (hasCollection.value) {
    await verifyCollectionModel();
    return;
  }

  console.log(`Creating collection "${collectionName}"...`);
  const settings = configuredModel();
  verified = null;

  await milvus.createCollection({
    collection_name: collectionName,
    description: settingsToDescription(settings),
    properties: settingsToProperties(settings),
    fields: [
      {
        name: 'id',
        data_type: DataType.VarChar,
        is_primary_key: true,
        max_length: 64,
      },
      {
        name: 'embedding',
        data_type: DataType.FloatVector,
        dim: CONFIG.embeddingDimensions,
      },
      { name: 'file_path', data_type: DataType.VarChar, max_length: 512 },
      { name: 'language', data_type: DataType.VarChar, max_length: 16 },
      { name: 'module', data_type: DataType.VarChar, max_length: 64 },
      { name: 'chunk_type', data_type: DataType.VarChar, max_length: 32 },
      { name: 'symbol_name', data_type: DataType.VarChar, max_length: 256 },
      { name: 'start_line', data_type: DataType.Int32 },
      { name: 'end_line', data_type: DataType.Int32 },
      { name: 'content', data_type: DataType.VarChar, max_length: 16384 },
      { name: 'last_modified', data_type: DataType.VarChar, max_length: 32 },
      // sha256 of the file's text when this chunk was embedded (0.8.0). The collection, not
      // the ledger, is then the record of which version of each file is indexed.
      { name: 'file_hash', data_type: DataType.VarChar, max_length: 64 },
    ],
  });
  hashField = Promise.resolve(true);

  await milvus.createIndex({
    collection_name: collectionName,
    field_name: 'embedding',
    index_type: 'IVF_FLAT',
    metric_type: MetricType.COSINE,
    params: { nlist: 128 },
  });

  await milvus.loadCollection({ collection_name: collectionName });

  console.log(`Collection "${collectionName}" created and loaded.`);
}

/** Pair chunks with their embeddings, dropping any chunk whose embedding failed (null). */
export function pairEmbedded(
  chunks: Chunk[],
  embeddings: (number[] | null)[],
): { kept: [Chunk, number[]][]; skipped: Chunk[] } {
  const kept: [Chunk, number[]][] = [];
  const skipped: Chunk[] = [];
  chunks.forEach((chunk, idx) => {
    const emb = embeddings[idx];
    if (Array.isArray(emb)) kept.push([chunk, emb]);
    else skipped.push(chunk);
  });
  return { kept, skipped };
}

let hashField: Promise<boolean> | null = null;

/**
 * Whether the collection has the `file_hash` field. Collections made before 0.8.0 don't, and
 * Milvus 2.5 can't add a field to an existing collection: rebuild one with `index --full`
 * (after `codesearch cache seed`, so the rebuild embeds nothing) to get it.
 */
export function hasFileHashField(): Promise<boolean> {
  if (!hashField) {
    hashField = getMilvusClient()
      .describeCollection({ collection_name: CONFIG.collectionName })
      .then((desc: any) => (desc.schema?.fields ?? []).some((f: any) => f.name === 'file_hash'));
    hashField.catch(() => {
      hashField = null;
    });
  }
  return hashField;
}

/**
 * Every file the collection holds chunks for, with the distinct file hashes of those chunks
 * (null for a chunk with no recorded hash). More than one hash for a file means chunks from two
 * versions of it are mixed. Reads the whole collection with a query iterator.
 */
export async function fileRecords(): Promise<Map<string, (string | null)[]>> {
  const withHash = await hasFileHashField();
  const out = new Map<string, Set<string | null>>();
  await scanRows(withHash ? ['file_path', 'file_hash'] : ['file_path'], (row) => {
    const p = String(row.file_path);
    const h = withHash && row.file_hash ? String(row.file_hash) : null;
    if (!out.has(p)) out.set(p, new Set());
    out.get(p)!.add(h);
  });
  return new Map([...out].map(([p, hs]) => [p, [...hs]]));
}

/** Every row's text and vector, for `codesearch cache seed`. */
export async function scanVectors(onBatch: (rows: { content: string; embedding: number[] }[]) => void): Promise<void> {
  let batch: { content: string; embedding: number[] }[] = [];
  await scanRows(['content', 'embedding'], (row) => {
    batch.push({ content: String(row.content), embedding: row.embedding as number[] });
    if (batch.length >= 1000) {
      onBatch(batch);
      batch = [];
    }
  });
  if (batch.length) onBatch(batch);
}

async function scanRows(outputFields: string[], onRow: (row: any) => void): Promise<void> {
  const iterator = await getMilvusClient().queryIterator({
    collection_name: CONFIG.collectionName,
    filter: '',
    output_fields: outputFields,
    batchSize: 2000,
    consistency_level: 'Strong' as any,
  });
  for await (const rows of iterator) {
    for (const row of rows as any[]) onRow(row);
  }
}

export async function upsertChunks(
  chunks: Chunk[],
  embeddings: (number[] | null)[],
  fileHash?: string,
): Promise<void> {
  const milvus = getMilvusClient();
  const collectionName = CONFIG.collectionName;

  if (chunks.length === 0) return;
  const withHash = await hasFileHashField();

  const batchSize = 100;
  for (let i = 0; i < chunks.length; i += batchSize) {
    const batchChunks = chunks.slice(i, i + batchSize);
    const batchEmbeddings = embeddings.slice(i, i + batchSize);

    const { kept, skipped } = pairEmbedded(batchChunks, batchEmbeddings);
    if (skipped.length > 0) {
      console.warn(
        `\n  Skipped ${skipped.length} chunk(s) with no embedding: `
          + skipped.map((c) => `${c.filePath}:${c.startLine}`).join(', '),
      );
    }
    if (kept.length === 0) continue;

    const data = kept.map(([chunk, embedding]) => ({
      id: chunk.id,
      embedding,
      file_path: chunk.filePath,
      language: chunk.language,
      module: chunk.module,
      chunk_type: chunk.chunkType,
      symbol_name: chunk.symbolName || '',
      start_line: chunk.startLine,
      end_line: chunk.endLine,
      content: chunk.content.slice(0, 16000),
      last_modified: chunk.lastModified,
      ...(withHash ? { file_hash: fileHash ?? '' } : {}),
    }));

    await milvus.upsert({
      collection_name: collectionName,
      data,
    });
  }
}

/*
 * Values never go into a filter expression as text: the expression names a placeholder
 * (`file_path == {path}`) and Milvus takes the value from `exprValues` (filter templating),
 * so a quote or backslash in a path, or a crafted `module` argument, is only ever a value.
 */

/** Values per delete request. */
const DELETE_BATCH = 500;

export async function deleteByFilePaths(filePaths: string[]): Promise<void> {
  const milvus = getMilvusClient();
  const collectionName = CONFIG.collectionName;

  if (filePaths.length === 0) return;

  for (let i = 0; i < filePaths.length; i += DELETE_BATCH) {
    await milvus.delete({
      collection_name: collectionName,
      filter: 'file_path in {paths}',
      exprValues: { paths: filePaths.slice(i, i + DELETE_BATCH) },
    });
  }
}

/** Ids of every chunk stored for one file. Strong consistency so rows written moments ago count. */
export async function idsForFile(filePath: string): Promise<string[]> {
  const milvus = getMilvusClient();
  const res = await milvus.query({
    collection_name: CONFIG.collectionName,
    filter: 'file_path == {path}',
    exprValues: { path: filePath },
    output_fields: ['id'],
    consistency_level: 'Strong' as any,
  });
  return (res.data ?? []).map((r: any) => String(r.id));
}

export async function deleteByIds(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const milvus = getMilvusClient();
  for (let i = 0; i < ids.length; i += DELETE_BATCH) {
    await milvus.delete({
      collection_name: CONFIG.collectionName,
      filter: 'id in {ids}',
      exprValues: { ids: ids.slice(i, i + DELETE_BATCH) },
    });
  }
}

/** Exact row count (count(*) with strong consistency), falling back to the collection statistics. */
export async function countRows(): Promise<number> {
  const milvus = getMilvusClient();
  try {
    const res = await milvus.query({
      collection_name: CONFIG.collectionName,
      filter: '',
      output_fields: ['count(*)'],
      consistency_level: 'Strong' as any,
    });
    const n = Number((res.data?.[0] as any)?.['count(*)']);
    if (Number.isFinite(n)) return n;
  } catch {
    /* older Milvus: use the statistics */
  }
  return (await getCollectionStats()).count;
}

export interface SearchResult {
  filePath: string;
  symbolName: string;
  chunkType: string;
  startLine: number;
  endLine: number;
  content: string;
  score: number;
  module: string;
  language: string;
}

export interface SearchFilters {
  module?: string;
  language?: string;
  chunkType?: string;
  /** Path patterns to leave out (see ignore.ts). */
  ignore?: readonly string[];
  /** A Milvus expression the file path must match (the docs section of a scoped search). */
  only?: string;
}

/**
 * The filter for a search: `module`, `language` and `chunk_type` (which arrive from MCP and HTTP
 * callers) as placeholders with their values in `exprValues`, never pasted into the expression.
 * The ignore and `only` parts are built by ignore.ts, which escapes them itself.
 */
export function buildSearchFilter(filters?: SearchFilters): { filter?: string; exprValues?: Record<string, string> } {
  const parts: string[] = [];
  const values: Record<string, string> = {};
  if (filters?.module) {
    parts.push('module == {module}');
    values.module = filters.module;
  }
  if (filters?.language) {
    parts.push('language == {language}');
    values.language = filters.language;
  }
  if (filters?.chunkType) {
    parts.push('chunk_type == {chunk_type}');
    values.chunk_type = filters.chunkType;
  }
  const ignoreExpr = buildIgnoreExpr(filters?.ignore ?? []);
  if (ignoreExpr) parts.push(`(${ignoreExpr})`);
  if (filters?.only) parts.push(`(${filters.only})`);
  return {
    filter: parts.length > 0 ? parts.join(' && ') : undefined,
    exprValues: Object.keys(values).length > 0 ? values : undefined,
  };
}

export async function searchChunks(
  queryEmbedding: number[],
  topK: number = 10,
  filters?: SearchFilters,
): Promise<SearchResult[]> {
  const milvus = getMilvusClient();
  const collectionName = CONFIG.collectionName;

  const { filter: filterExpr, exprValues } = buildSearchFilter(filters);

  const results = await milvus.search({
    collection_name: collectionName,
    vector: queryEmbedding,
    limit: topK,
    output_fields: [
      'file_path',
      'symbol_name',
      'chunk_type',
      'start_line',
      'end_line',
      'content',
      'module',
      'language',
    ],
    filter: filterExpr,
    exprValues,
    params: { nprobe: 16 },
  });

  return (results.results || []).map((r: any) => ({
    filePath: r.file_path,
    symbolName: r.symbol_name,
    chunkType: r.chunk_type,
    startLine: r.start_line,
    endLine: r.end_line,
    content: r.content,
    score: r.score,
    module: r.module,
    language: r.language,
  }));
}

export async function getCollectionStats(): Promise<{ count: number }> {
  const milvus = getMilvusClient();
  const stats = await milvus.getCollectionStatistics({
    collection_name: CONFIG.collectionName,
  });
  const rowCount = stats.data?.row_count ?? stats.stats?.[0]?.value ?? 0;
  return { count: Number(rowCount) };
}

export async function dropCollection(): Promise<void> {
  const milvus = getMilvusClient();
  verified = null;
  hashField = null;
  await milvus.dropCollection({ collection_name: CONFIG.collectionName });
  console.log(`Collection "${CONFIG.collectionName}" dropped.`);
}
