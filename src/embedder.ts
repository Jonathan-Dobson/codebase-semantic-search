import { CONFIG } from './config.js';

/** Characters of a chunk sent to the model. Ollama also truncates to the model's context (truncate: true). */
export const MAX_EMBED_CHARS = 3500;

interface EmbedResponse {
  embeddings: number[][];
}

/**
 * One request to Ollama's /api/embed with a list of inputs. /api/embed returns unit-length
 * vectors; the legacy /api/embeddings did not, but the collection uses cosine similarity, so
 * collections built through the old endpoint rank the same.
 */
async function embedRequest(inputs: string[]): Promise<number[][]> {
  const response = await fetch(`${CONFIG.ollamaHost}/api/embed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: CONFIG.embeddingModel, input: inputs, truncate: true }),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(
      `Ollama embedding failed: ${response.status} ${response.statusText} - ${body.slice(0, 200)}`,
    );
  }
  const data = (await response.json()) as EmbedResponse;
  if (!Array.isArray(data.embeddings) || data.embeddings.length !== inputs.length) {
    throw new Error(`Ollama returned ${data.embeddings?.length ?? 0} embeddings for ${inputs.length} inputs`);
  }
  for (const e of data.embeddings) {
    if (e.length !== CONFIG.embeddingDimensions) {
      throw new Error(
        `${CONFIG.embeddingModel} returned ${e.length}-dim vectors but embeddingDimensions is ${CONFIG.embeddingDimensions}`,
      );
    }
  }
  return data.embeddings;
}

/** The text sent for a chunk: the first MAX_EMBED_CHARS characters, after the document prefix. */
export function documentInput(text: string): string {
  return `${CONFIG.documentPrefix}${text.slice(0, MAX_EMBED_CHARS)}`;
}

export function queryInput(query: string): string {
  return `${CONFIG.queryPrefix}${query}`;
}

export async function embedText(text: string): Promise<number[]> {
  return (await embedRequest([documentInput(text)]))[0];
}

export async function embedQuery(query: string): Promise<number[]> {
  return (await embedRequest([queryInput(query)]))[0];
}

/**
 * Embed chunks, `batchSize` per request. If a request fails, its texts are retried one at a
 * time so one bad text costs only itself. A text that still fails comes back as null.
 */
export async function embedBatch(
  texts: string[],
  batchSize = 10,
): Promise<(number[] | null)[]> {
  const results: (number[] | null)[] = [];

  for (let i = 0; i < texts.length; i += batchSize) {
    const batch = texts.slice(i, i + batchSize);
    try {
      results.push(...(await embedRequest(batch.map(documentInput))));
      continue;
    } catch (err: any) {
      if (batch.length > 1) {
        console.warn(`\n  Warning: batch embedding failed (${err.message}); retrying ${batch.length} texts one by one.`);
      }
    }
    for (const t of batch) {
      try {
        results.push(await embedText(t));
      } catch (err: any) {
        console.warn(
          `\n  Warning: embedding failed for text (${t.length} chars): ${err.message}`,
        );
        // null = "not embedded". This used to be a zero vector, which has no direction,
        // so its similarity to any query is meaningless — the chunk was indexed as noise.
        // The indexer keeps the file's previous chunks and retries it next run.
        results.push(null);
      }
    }
  }

  return results;
}
