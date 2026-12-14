/**
 * Embedding cache (issue #9, proposal 2): vectors already computed, kept in SQLite so the
 * same text is never sent to the model twice. A branch switch and back, a rebase, a revert,
 * or a rebuild after the collection was dropped become lookups.
 *
 * Key: sha256(model + "\0" + documentPrefix + "\0" + chunkText). The vector depends on
 * exactly those three things, so a different model or prefix never finds another's vectors,
 * and both can sit in one cache (switching back is free).
 * Value: the vector as float32 bytes (Milvus stores float32 too, so nothing is lost) and its
 * dimensions, plus when it was last used, for the size cap (least recently used goes first).
 *
 * The file lives outside the project (`cacheFile` in config.ts), so every worktree of a
 * project shares it. It uses `node:sqlite`, built into Node 22.13+ and 23.4+ (22.5–22.12
 * behind --experimental-sqlite). On older Node, openEmbedCache returns null and indexing
 * works as before, just without the cache.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

/** What a vector depends on besides the text. */
export interface CacheSettings {
  embeddingModel: string;
  documentPrefix: string;
}

/** Ollama treats a model name without a tag as `:latest`; key them the same. */
function normModel(model: string): string {
  return model.includes(':') ? model : `${model}:latest`;
}

export function cacheKey(s: CacheSettings, text: string): Buffer {
  return crypto
    .createHash('sha256')
    .update(normModel(s.embeddingModel) + '\0' + s.documentPrefix + '\0' + text)
    .digest();
}

export interface CacheStats {
  file: string;
  entries: number;
  /** Bytes of vector data held (what the size cap counts). */
  vectorBytes: number;
  /** Size of the database file on disk. */
  fileBytes: number;
  /** Entries per model, for `codesearch cache stats`. */
  byModel: { model: string; entries: number }[];
}

/** Rough per-row cost on top of the vector: key, model name, dimensions, timestamp, b-tree. */
const ROW_OVERHEAD = 96;

// Minimal shape of node:sqlite's DatabaseSync that we use; typed loosely so this file
// compiles against @types/node versions without node:sqlite.
interface Stmt {
  run(...args: unknown[]): unknown;
  get(...args: unknown[]): any;
  all(...args: unknown[]): any[];
}
interface Db {
  exec(sql: string): void;
  prepare(sql: string): Stmt;
  close(): void;
}

export class EmbedCache {
  private getStmt: Stmt;
  private putStmt: Stmt;
  private touchStmt: Stmt;

  constructor(private db: Db, readonly file: string) {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS vectors (
        key        BLOB PRIMARY KEY,
        model      TEXT NOT NULL,
        dimensions INTEGER NOT NULL,
        vector     BLOB NOT NULL,
        last_used  INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS vectors_last_used ON vectors(last_used);
    `);
    this.getStmt = db.prepare('SELECT dimensions, vector FROM vectors WHERE key = ?');
    this.putStmt = db.prepare(
      'INSERT OR REPLACE INTO vectors (key, model, dimensions, vector, last_used) VALUES (?, ?, ?, ?, ?)',
    );
    this.touchStmt = db.prepare('UPDATE vectors SET last_used = ? WHERE key = ?');
  }

  /**
   * One entry per text: its cached vector, or null when it isn't cached. Hits are marked as
   * used now, so the size cap keeps them.
   */
  getMany(s: CacheSettings, texts: string[]): (number[] | null)[] {
    const now = Date.now();
    const out: (number[] | null)[] = [];
    this.tx(() => {
      for (const t of texts) {
        const key = cacheKey(s, t);
        const row = this.getStmt.get(key);
        const vec = row ? decode(row.vector, Number(row.dimensions)) : null;
        if (vec) this.touchStmt.run(now, key);
        out.push(vec);
      }
    });
    return out;
  }

  /** How many of `texts` are cached, without marking them used (estimates). */
  countCached(s: CacheSettings, texts: string[]): number {
    const has = this.db.prepare('SELECT 1 FROM vectors WHERE key = ?');
    let n = 0;
    for (const t of texts) if (has.get(cacheKey(s, t))) n++;
    return n;
  }

  /** Store vectors; a null vector (the embed failed) is skipped. */
  putMany(s: CacheSettings, texts: string[], vectors: (number[] | null)[]): void {
    const now = Date.now();
    const model = normModel(s.embeddingModel);
    this.tx(() => {
      texts.forEach((t, i) => {
        const v = vectors[i];
        if (!Array.isArray(v) || v.length === 0) return;
        this.putStmt.run(cacheKey(s, t), model, v.length, encode(v), now);
      });
    });
  }

  stats(): CacheStats {
    const row = this.db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(vector)), 0) AS bytes FROM vectors').get();
    const byModel = this.db
      .prepare('SELECT model, COUNT(*) AS n FROM vectors GROUP BY model ORDER BY n DESC')
      .all()
      .map((r: any) => ({ model: String(r.model), entries: Number(r.n) }));
    let fileBytes = 0;
    for (const f of [this.file, `${this.file}-wal`]) {
      try {
        fileBytes += fs.statSync(f).size;
      } catch {
        /* absent */
      }
    }
    return { file: this.file, entries: Number(row.n), vectorBytes: Number(row.bytes), fileBytes, byModel };
  }

  /** Estimated bytes the cap counts: vector data plus a fixed overhead per row. */
  size(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(vector)), 0) AS bytes FROM vectors').get();
    return Number(row.bytes) + Number(row.n) * ROW_OVERHEAD;
  }

  /**
   * Remove the least recently used entries until the cache holds at most `maxBytes`
   * (estimated). Returns how many were removed. `vacuum` also shrinks the file on disk
   * (slower; `codesearch cache prune` does it, the indexer doesn't).
   */
  prune(maxBytes: number, opts: { vacuum?: boolean } = {}): number {
    let removed = 0;
    let over = this.size() - maxBytes;
    if (over > 0) {
      const rows = this.db.prepare('SELECT key, LENGTH(vector) AS len FROM vectors ORDER BY last_used ASC').all();
      const del = this.db.prepare('DELETE FROM vectors WHERE key = ?');
      this.tx(() => {
        for (const r of rows) {
          if (over <= 0) break;
          del.run(r.key);
          over -= Number(r.len) + ROW_OVERHEAD;
          removed++;
        }
      });
    }
    if (opts.vacuum) {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE); VACUUM;');
    }
    return removed;
  }

  clear(): number {
    const n = Number(this.db.prepare('SELECT COUNT(*) AS n FROM vectors').get().n);
    this.db.exec('DELETE FROM vectors; PRAGMA wal_checkpoint(TRUNCATE); VACUUM;');
    return n;
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }

  private tx(fn: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}

function encode(v: number[]): Uint8Array {
  const f = Float32Array.from(v);
  return new Uint8Array(f.buffer, f.byteOffset, f.byteLength);
}

function decode(blob: Uint8Array, dimensions: number): number[] | null {
  if (!blob || blob.byteLength !== dimensions * 4) return null; // damaged row: treat as a miss
  // Copy to an aligned buffer: a BLOB's offset need not be a multiple of 4.
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return Array.from(new Float32Array(copy.buffer));
}

let sqliteModule: Promise<{ DatabaseSync: new (file: string) => Db } | null> | null = null;
let warned = false;

/** node:sqlite, or null when this Node doesn't have it (older than 22.13, or 22.5–22.12 without the flag). */
function loadSqlite() {
  if (!sqliteModule) {
    // Node 22 prints "ExperimentalWarning: SQLite is an experimental feature" when node:sqlite
    // loads (Node 24 doesn't). The cache only uses its stable core, so drop that one warning;
    // every other warning still goes through.
    const emit = process.emitWarning;
    process.emitWarning = function (this: unknown, warning: string | Error, ...rest: any[]) {
      if (isSqliteExperimentalWarning(warning, rest[0])) return;
      return (emit as (...a: any[]) => void).call(process, warning, ...rest);
    } as typeof process.emitWarning;
    sqliteModule = import('node:sqlite' as string)
      .then(
        (m: any) => m as { DatabaseSync: new (file: string) => Db },
        () => null,
      )
      .finally(() => {
        process.emitWarning = emit;
      });
  }
  return sqliteModule;
}

/** The warning Node emits when node:sqlite loads: type ExperimentalWarning, message about SQLite. */
export function isSqliteExperimentalWarning(warning: string | Error, typeOrOptions?: unknown): boolean {
  const message = typeof warning === 'string' ? warning : warning?.message ?? '';
  const type = typeof warning !== 'string' && warning?.name && warning.name !== 'Error'
    ? warning.name
    : typeof typeOrOptions === 'string'
      ? typeOrOptions
      : (typeOrOptions as { type?: string } | undefined)?.type;
  return type === 'ExperimentalWarning' && /sqlite/i.test(message);
}

/** Whether this Node can open the cache at all. */
export async function cacheSupported(): Promise<boolean> {
  return (await loadSqlite()) !== null;
}

/**
 * Open (creating if needed) the cache at `file`. Returns null, with one warning per process,
 * when node:sqlite isn't available or the file can't be opened; callers then embed everything.
 */
export async function openEmbedCache(file: string, warn: (msg: string) => void = console.warn): Promise<EmbedCache | null> {
  const sqlite = await loadSqlite();
  if (!sqlite) {
    if (!warned) {
      warned = true;
      warn(`Embedding cache off: this Node (${process.version}) has no node:sqlite. Use Node 22.13+ to cache embeddings.`);
    }
    return null;
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    return new EmbedCache(new sqlite.DatabaseSync(file), file);
  } catch (err: any) {
    if (!warned) {
      warned = true;
      warn(`Embedding cache off: could not open ${file}: ${err.message}`);
    }
    return null;
  }
}
