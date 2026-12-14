// In-memory stand-ins for Milvus and Ollama, so indexer and watcher tests run without the stack.
import type { Chunk } from '../../src/chunker.js';
import type { IndexStore, EmbedFn } from '../../src/indexer.js';

export class FakeStore implements IndexStore {
  rows = new Map<string, Chunk>();
  /** The vector stored with each chunk id. */
  vectors = new Map<string, number[]>();
  /** The file hash stored with each chunk id ('' = none). */
  hashes = new Map<string, string>();
  /** false = a collection made before 0.8.0, whose rows record no file hash. */
  withHash = true;
  ops: string[] = [];
  async ensure() {}
  async drop() { this.rows.clear(); this.vectors.clear(); this.hashes.clear(); }
  async count() { return this.rows.size; }
  async idsForFile(filePath: string) {
    return [...this.rows.values()].filter((c) => c.filePath === filePath).map((c) => c.id);
  }
  async upsert(chunks: Chunk[], embeddings: number[][] = [], fileHash?: string) {
    chunks.forEach((c, i) => {
      this.rows.set(c.id, c);
      if (embeddings[i]) this.vectors.set(c.id, embeddings[i]);
      this.hashes.set(c.id, this.withHash ? fileHash ?? '' : '');
    });
    this.ops.push(`upsert ${chunks[0]?.filePath}`);
  }
  async deleteIds(ids: string[]) {
    for (const id of ids) {
      this.rows.delete(id);
      this.vectors.delete(id);
      this.hashes.delete(id);
    }
    if (ids.length) this.ops.push(`deleteIds ${ids.length}`);
  }
  async deleteFiles(paths: string[]) {
    for (const [id, c] of this.rows) {
      if (paths.includes(c.filePath)) {
        this.rows.delete(id);
        this.vectors.delete(id);
        this.hashes.delete(id);
      }
    }
    this.ops.push(`deleteFiles ${paths.join(',')}`);
  }
  async hasFileHash() { return this.withHash; }
  async fileRecords() {
    const out = new Map<string, Set<string | null>>();
    for (const [id, c] of this.rows) {
      if (!out.has(c.filePath)) out.set(c.filePath, new Set());
      out.get(c.filePath)!.add(this.withHash ? this.hashes.get(id) || null : null);
    }
    return new Map([...out].map(([p, hs]) => [p, [...hs]]));
  }
  /** Every row's text and vector, like milvus.scanVectors. */
  async scanVectors(onBatch: (rows: { content: string; embedding: number[] }[]) => void) {
    onBatch([...this.rows].map(([id, c]) => ({ content: c.content, embedding: this.vectors.get(id)! })));
  }
  /** "path:start-end" for every stored chunk, sorted. */
  keys() {
    return [...this.rows.values()].map((c) => `${c.filePath}:${c.startLine}-${c.endLine}`).sort();
  }
}

export interface FakeEmbed {
  fn: EmbedFn;
  /** Texts embedded so far. */
  count: () => number;
  calls: () => number;
}

/**
 * A fake embedder. `failOnCall` throws on that call number (1-based) to simulate a kill mid-run.
 * `vector` chooses each text's vector (default [1, 0, 0]).
 */
export function fakeEmbed(opts: { failOnCall?: number; delayMs?: number; vector?: (text: string) => number[] } = {}): FakeEmbed {
  let texts = 0;
  let calls = 0;
  return {
    fn: async (batch) => {
      calls++;
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      if (opts.failOnCall === calls) throw new Error('simulated crash');
      texts += batch.length;
      return batch.map((t) => (opts.vector ? opts.vector(t) : [1, 0, 0]));
    },
    count: () => texts,
    calls: () => calls,
  };
}

export async function waitFor(cond: () => boolean, timeoutMs: number, what = 'condition') {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
