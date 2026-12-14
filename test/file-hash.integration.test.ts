// Opt-in, against a REAL Milvus + Ollama (CODESEARCH_IT=1 npm test). Builds a throwaway
// collection from two tiny files, checks rows carry file_hash, that a lost ledger is rebuilt
// from the collection without embedding, that verify finds no drift, and that cache seed reads
// every vector. Drops the collection afterwards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const enabled = process.env.CODESEARCH_IT === '1';
const collection = `csearch_it_hash_${process.pid}_${Date.now()}`;

test('file_hash on rows, ledger rebuilt from the collection, verify and seed', { skip: !enabled && 'set CODESEARCH_IT=1' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'csearch-it-hash-'));
  process.env.CODESEARCH_LOCK_DIR = path.join(root, '.state', 'locks');
  process.env.CODESEARCH_CACHE_DIR = path.join(root, '.state', 'cache');
  process.env.CODESEARCH_TRACK_DIR = path.join(root, '.state', 'tracking');
  for (const k of ['EMBEDDING_MODEL', 'EMBEDDING_DOCUMENT_PREFIX', 'EMBEDDING_QUERY_PREFIX', 'EMBEDDING_DIMENSIONS']) delete process.env[k];
  fs.writeFileSync(path.join(root, '.codesearchrc.json'), JSON.stringify({ indexDirs: ['src'], collectionName: collection }));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'auth.ts'), 'export function verifyPassword(hash: string, password: string): boolean {\n  return timingSafeCompare(hash, hashPassword(password));\n}\n');
  fs.writeFileSync(path.join(root, 'src', 'invoice.ts'), 'export function invoiceTotal(lines: { qty: number; price: number }[]): number {\n  return lines.reduce((sum, l) => sum + l.qty * l.price, 0);\n}\n');
  process.chdir(root);

  const { runIndexer } = await import('../src/indexer.js');
  const { fileRecords, hasFileHashField, scanVectors, dropCollection } = await import('../src/milvus.js');
  const { hashContent } = await import('../src/walker.js');
  const { verifyIndex, formatReport } = await import('../src/verify.js');
  const { CONFIG } = await import('../src/config.js');
  assert.equal(CONFIG.collectionName, collection, 'refusing to run: CONFIG did not pick up the throwaway collection');
  const log = console.log;
  console.log = () => {};
  try {
    const first = await runIndexer({ quiet: true });
    assert.equal(first.chunksEmbedded, 2);
    assert.equal(await hasFileHashField(), true);
    const records = await fileRecords();
    assert.deepEqual(records.get('src/auth.ts'), [hashContent(fs.readFileSync(path.join(root, 'src', 'auth.ts'), 'utf-8'))]);
    assert.equal(records.size, 2);

    fs.rmSync(CONFIG.stateFile);
    const rebuilt = await runIndexer({ quiet: true, cache: null });
    assert.equal(rebuilt.chunksEmbedded, 0, 'the lost ledger is rebuilt from the collection');
    assert.equal(rebuilt.filesHashed, 2);

    const report = await verifyIndex();
    assert.equal(report.drift, false, formatReport(report));
    assert.equal(report.withHash, true);

    let rows = 0;
    await scanVectors((batch) => {
      rows += batch.length;
      for (const r of batch) assert.equal(r.embedding.length, 768);
    });
    assert.equal(rows, 2);
  } finally {
    console.log = log;
    await dropCollection().catch(() => {});
  }
});
