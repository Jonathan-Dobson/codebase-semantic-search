// In-memory stand-ins for Milvus and Ollama, so indexer and watcher tests run without the stack.
import type { Chunk } from '../../src/chunker.js';
import type { IndexStore, EmbedFn } from '../../src/indexer.js';

export class FakeStore implements IndexStore {
  rows = new Map<string, Chunk>();
  ops: string[] = [];
  async ensure() {}
  async drop() { this.rows.clear(); }
  async count() { return this.rows.size; }
  async idsForFile(filePath: string) {
    return [...this.rows.values()].filter((c) => c.filePath === filePath).map((c) => c.id);
  }
  async upsert(chunks: Chunk[]) {
    for (const c of chunks) this.rows.set(c.id, c);
    this.ops.push(`upsert ${chunks[0]?.filePath}`);
  }
  async deleteIds(ids: string[]) {
    for (const id of ids) this.rows.delete(id);
    if (ids.length) this.ops.push(`deleteIds ${ids.length}`);
  }
  async deleteFiles(paths: string[]) {
    for (const [id, c] of this.rows) if (paths.includes(c.filePath)) this.rows.delete(id);
    this.ops.push(`deleteFiles ${paths.join(',')}`);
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

/** A fake embedder. `failOnCall` throws on that call number (1-based) to simulate a kill mid-run. */
export function fakeEmbed(opts: { failOnCall?: number; delayMs?: number } = {}): FakeEmbed {
  let texts = 0;
  let calls = 0;
  return {
    fn: async (batch) => {
      calls++;
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      if (opts.failOnCall === calls) throw new Error('simulated crash');
      texts += batch.length;
      return batch.map(() => [1, 0, 0]);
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
