// Opt-in, against a REAL Milvus (CODESEARCH_IT=1 npm test). Needs no Ollama: rows are written
// with made-up vectors. Builds a throwaway collection and drops it afterwards.
//
// Filter values reach Milvus as `exprValues`, not pasted into the expression, so a crafted
// `module` value can't widen a search, and paths with quotes or backslashes delete exactly
// their own rows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const enabled = process.env.CODESEARCH_IT === '1';
const collection = `csearch_it_filter_${process.pid}_${Date.now()}`;

test('filter values are values: no injection, odd paths deleted exactly', { skip: !enabled && 'set CODESEARCH_IT=1' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'csearch-it-'));
  fs.writeFileSync(path.join(root, '.codesearchrc.json'), JSON.stringify({ collectionName: collection }));
  process.chdir(root);

  const milvusMod = await import('../src/milvus.js');
  const { ensureCollection, upsertChunks, searchChunks, deleteByFilePaths, idsForFile, deleteByIds, dropCollection } = milvusMod;
  const { CONFIG } = await import('../src/config.js');
  assert.equal(CONFIG.collectionName, collection, 'refusing to run: CONFIG did not pick up the throwaway collection');
  assert.ok(CONFIG.collectionName.startsWith('csearch_it_'));

  const evil = 'x" || module != "';
  const paths = ['src/a.ts', 'src/b "quoted".ts', 'src\\back\\slash.ts', 'src/it\'s.ts'];
  const modules = ['core', 'web', evil, 'core'];
  const dim = CONFIG.embeddingDimensions;
  const vec = (i: number) => Array.from({ length: dim }, (_, d) => (d === i ? 1 : 0.01));
  const quiet = console.log;
  console.log = () => {};
  try {
    await ensureCollection();
    for (let i = 0; i < paths.length; i++) {
      await upsertChunks([{
        id: `id${i}`, content: `chunk ${i}`, filePath: paths[i], language: 'typescript', module: modules[i],
        chunkType: 'function', symbolName: `f${i}`, startLine: 1, endLine: 2, lastModified: '',
      }], [vec(i)]);
    }
    const found = async (filters: Parameters<typeof searchChunks>[2]) =>
      (await searchChunks(vec(0), 10, filters)).map((r) => r.filePath).sort();
    // searchChunks reads at Milvus's default (Bounded) consistency, which can trail a write by a
    // few seconds: wait until the collection shows `n` rows before asserting.
    const settle = async (n: number) => {
      for (let i = 0; i < 30 && (await found({})).length !== n; i++) await new Promise((r) => setTimeout(r, 500));
    };
    await settle(4);

    assert.deepEqual(await found({ module: evil }), [paths[2]], 'a crafted module value must match only itself');
    assert.deepEqual(await found({ module: 'core' }), [paths[0], paths[3]].sort());
    assert.deepEqual(await idsForFile(paths[1]), ['id1']);

    await deleteByFilePaths([paths[1], paths[2]]);
    await settle(2);
    assert.deepEqual(await found({}), [paths[0], paths[3]].sort(), 'the quoted and backslashed paths are deleted, nothing else');

    await deleteByIds(['id3']);
    await settle(1);
    assert.deepEqual(await found({}), [paths[0]]);
  } finally {
    console.log = quiet;
    if (CONFIG.collectionName === collection) await dropCollection().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});
