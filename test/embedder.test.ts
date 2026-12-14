import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// A project on the default model (nomic), so the expected prefixes are the old ones.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'csearch-embed-'));
fs.writeFileSync(path.join(root, '.codesearchrc.json'), JSON.stringify({ embeddingDimensions: 3 }));
process.chdir(root);
for (const k of ['EMBEDDING_MODEL', 'EMBEDDING_DOCUMENT_PREFIX', 'EMBEDDING_QUERY_PREFIX', 'EMBEDDING_DIMENSIONS']) delete process.env[k];
const { embedBatch, embedQuery, MAX_EMBED_CHARS } = await import('../src/embedder.js');

type Req = { url: string; body: any };
function fakeOllama(t: any, opts: { failWhen?: (inputs: string[]) => boolean; dim?: number } = {}) {
  const requests: Req[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: any) => {
    const body = JSON.parse(init.body);
    requests.push({ url, body });
    if (opts.failWhen?.(body.input)) return new Response('boom', { status: 500, statusText: 'Internal' });
    return Response.json({ embeddings: body.input.map(() => Array(opts.dim ?? 3).fill(0.5)) });
  });
  return requests;
}

test('a failed embedding comes back as null, not a zero vector', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('ollama down'); });
  t.mock.method(console, 'warn', () => {});
  assert.deepEqual(await embedBatch(['a', 'b']), [null, null]);
});

test('chunks go to /api/embed as one input array per batch, prefixed, truncated', async (t) => {
  const requests = fakeOllama(t);
  const long = 'x'.repeat(MAX_EMBED_CHARS + 100);
  const out = await embedBatch(['a', 'b', 'c', long], 3);
  assert.equal(out.length, 4);
  assert.equal(requests.length, 2, 'two requests for four texts at batch size 3');
  assert.match(requests[0].url, /\/api\/embed$/);
  assert.deepEqual(requests[0].body.input, ['search_document: a', 'search_document: b', 'search_document: c']);
  assert.equal(requests[0].body.truncate, true);
  assert.equal(requests[0].body.model, 'nomic-embed-text');
  assert.equal(requests[1].body.input[0], 'search_document: ' + 'x'.repeat(MAX_EMBED_CHARS));
});

test('a failed batch is retried one text at a time, so only the bad text is null', async (t) => {
  t.mock.method(console, 'warn', () => {});
  fakeOllama(t, { failWhen: (inputs) => inputs.length > 1 || inputs[0].endsWith('bad') });
  assert.deepEqual(await embedBatch(['ok1', 'bad', 'ok2'], 3), [[0.5, 0.5, 0.5], null, [0.5, 0.5, 0.5]]);
});

test('queries use the query prefix', async (t) => {
  const requests = fakeOllama(t);
  await embedQuery('where is auth');
  assert.deepEqual(requests[0].body.input, ['search_query: where is auth']);
});

test('vectors of the wrong size are an error, not silently stored', async (t) => {
  fakeOllama(t, { dim: 1024 });
  await assert.rejects(embedQuery('q'), /returned 1024-dim vectors but embeddingDimensions is 3/);
});
