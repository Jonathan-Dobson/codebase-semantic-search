// Opt-in, against a REAL Milvus + Ollama (CODESEARCH_IT=1 npm test). Builds a throwaway
// embeddinggemma collection from two tiny files, checks the settings are recorded on it and
// searchable, and drops it afterwards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const enabled = process.env.CODESEARCH_IT === '1';
const collection = `csearch_it_gemma_${process.pid}_${Date.now()}`;

test('an embeddinggemma collection records its settings and answers a search', { skip: !enabled && 'set CODESEARCH_IT=1' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'csearch-it-gemma-'));
  process.env.CODESEARCH_LOCK_DIR = path.join(root, '.locks');
  process.env.CODESEARCH_CACHE_DIR = path.join(root, '.cache');
  for (const k of ['EMBEDDING_MODEL', 'EMBEDDING_DOCUMENT_PREFIX', 'EMBEDDING_QUERY_PREFIX', 'EMBEDDING_DIMENSIONS']) delete process.env[k];
  fs.writeFileSync(path.join(root, '.codesearchrc.json'), JSON.stringify({ indexDirs: ['src'], collectionName: collection, embeddingModel: 'embeddinggemma' }));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'auth.ts'), 'export function verifyPassword(hash: string, password: string): boolean {\n  return timingSafeCompare(hash, hashPassword(password));\n}\n');
  fs.writeFileSync(path.join(root, 'src', 'invoice.ts'), 'export function invoiceTotal(lines: { qty: number; price: number }[]): number {\n  return lines.reduce((sum, l) => sum + l.qty * l.price, 0);\n}\n');
  process.chdir(root);

  const { runIndexer } = await import('../src/indexer.js');
  const { getRecordedModel, dropCollection } = await import('../src/milvus.js');
  const { runSearch } = await import('../src/search-run.js');
  const { CONFIG, configuredModel } = await import('../src/config.js');
  const { compareSettings, legacySettings } = await import('../src/model.js');
  assert.equal(CONFIG.collectionName, collection, 'refusing to run: CONFIG did not pick up the throwaway collection');
  const log = console.log;
  console.log = () => {};
  try {
    const result = await runIndexer({ quiet: true });
    assert.equal(result.chunksEmbedded, 2);
    const recorded = await getRecordedModel();
    assert.equal(recorded.source, 'collection');
    assert.deepEqual(recorded.settings, configuredModel());
    assert.equal(recorded.settings.documentPrefix, 'title: none | text: ');
    assert.ok(compareSettings(recorded.settings, legacySettings(768)).length > 0, 'a nomic config would be refused');

    // Search reads with bounded consistency, so fresh rows show up a moment later: wait for both.
    let top = '';
    let seen = 0;
    for (let i = 0; i < 30 && seen < 2; i++) {
      const out: any = await runSearch({ query: 'check a user password against its stored hash', minScore: 0 } as any);
      const hits = out.sections.flatMap((s: any) => s.hits);
      seen = hits.length;
      top = hits[0]?.filePath ?? '';
      if (seen < 2) await new Promise((r) => setTimeout(r, 500));
    }
    assert.equal(seen, 2, 'both chunks are searchable');
    assert.equal(top, path.join('src', 'auth.ts'));
  } finally {
    console.log = log;
    if (CONFIG.collectionName === collection) await dropCollection().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});
