// Issue #9, proposal 3: rows record their file's hash, the collection is the record of what's
// indexed (a lost ledger is rebuilt from it), and `status --verify` reports and fixes drift.
// Milvus and Ollama are faked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { FakeStore, fakeEmbed } from './helpers/fakes.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'csearch-verify-'));
process.env.CODESEARCH_LOCK_DIR = path.join(root, '.state', 'locks');
process.env.CODESEARCH_TRACK_DIR = path.join(root, '.state', 'tracking');
process.env.CODESEARCH_CACHE_DIR = path.join(root, '.state', 'cache');
for (const k of ['EMBEDDING_MODEL', 'EMBEDDING_DOCUMENT_PREFIX', 'CODESEARCH_EMBEDDING_CACHE']) delete process.env[k];
fs.writeFileSync(path.join(root, '.codesearchrc.json'), JSON.stringify({ indexDirs: ['docs'], collectionName: 'verify_test' }));
fs.writeFileSync(path.join(root, '.gitignore'), '.state\n.search-index-state*.json\n');
fs.mkdirSync(path.join(root, 'docs'));
const para = (n: string) => `This paragraph about ${n} is long enough to be a chunk of its own in the markdown chunker, which wants over thirty tokens.`;
const doc = (name: string, extra = '') => `# ${name}\n\n${para(name + ' intro')}${extra}\n\n## Usage\n\n${para(name + ' usage')}\n`;
const FILES = 10;
const rel = (i: number) => `docs/f${String(i).padStart(2, '0')}.md`;
for (let i = 0; i < FILES; i++) fs.writeFileSync(path.join(root, rel(i)), doc(`file ${i}`));
process.chdir(root);

const { runIndexer, ledgerFromCollection } = await import('../src/indexer.js');
const { walkFiles, hashContent, loadIndexState } = await import('../src/walker.js');
const { chunkFile } = await import('../src/chunker.js');
const { CONFIG } = await import('../src/config.js');
const { verifyIndex, fixDrift, formatReport, seedCache } = await import('../src/verify.js');
const { openEmbedCache } = await import('../src/embed-cache.js');

const log = console.log;
const quiet = () => {
  console.log = () => {};
  return () => {
    console.log = log;
  };
};

async function expectedKeys() {
  return (await walkFiles()).flatMap((f) => chunkFile(f).map((c) => `${c.filePath}:${c.startLine}-${c.endLine}`)).sort();
}
const fileHash = (r: string) => hashContent(fs.readFileSync(path.join(root, r), 'utf-8'));
const resetLedger = () => fs.rmSync(CONFIG.stateFile, { force: true });

async function indexed(opts: { withHash?: boolean } = {}) {
  resetLedger();
  const store = new FakeStore();
  store.withHash = opts.withHash ?? true;
  await runIndexer({ store, embed: fakeEmbed().fn, quiet: true, cache: null });
  return store;
}

test('every row records the content hash of its file', async () => {
  const store = await indexed();
  for (const [id, c] of store.rows) assert.equal(store.hashes.get(id), fileHash(c.filePath), c.filePath);
});

test('a lost ledger is rebuilt from the collection: 0 embeds, then nothing is even hashed', async () => {
  const store = await indexed();
  resetLedger();
  const embed = fakeEmbed();
  const run = await runIndexer({ store, embed: embed.fn, quiet: true, cache: null });
  assert.equal(embed.count(), 0, 'nothing embedded');
  assert.equal(run.filesHashed, FILES, 'each file hashed once to match its rows');
  assert.equal(run.filesChanged, 0);
  const { state } = loadIndexState();
  assert.equal(state.files[rel(3)].hash, fileHash(rel(3)));
  assert.equal((await runIndexer({ store, embed: embed.fn, quiet: true, cache: null })).filesHashed, 0);
});

test('a file edited while the ledger was lost is re-indexed, the rest are not', async () => {
  const store = await indexed();
  resetLedger();
  const file = path.join(root, rel(6));
  const original = fs.readFileSync(file, 'utf-8');
  try {
    fs.writeFileSync(file, doc('file 6', ' Edited while the ledger was gone.'));
    const embed = fakeEmbed();
    const run = await runIndexer({ store, embed: embed.fn, quiet: true, cache: null });
    assert.equal(run.filesIndexed, 1);
    assert.deepEqual(store.keys(), await expectedKeys());
  } finally {
    fs.writeFileSync(file, original);
  }
});

test('a collection made before 0.8.0 (no file_hash) cannot rebuild the ledger', async () => {
  const store = await indexed({ withHash: false });
  assert.equal(await ledgerFromCollection(store), null);
  const report = await verifyIndex({ store });
  assert.equal(report.withHash, false);
  assert.equal(report.drift, false);
  assert.match(formatReport(report), /comparing paths only/);
});

test('verify: an index in step has no drift; local edits are pending, not drift', async () => {
  const store = await indexed();
  let report = await verifyIndex({ store });
  assert.equal(report.drift, false, formatReport(report));
  assert.equal(report.collectionFiles, FILES);
  assert.equal(report.ledgerFiles, FILES);
  const file = path.join(root, rel(1));
  const original = fs.readFileSync(file, 'utf-8');
  try {
    fs.writeFileSync(file, doc('file 1', ' Edited.'));
    report = await verifyIndex({ store });
    assert.equal(report.drift, false);
    assert.deepEqual(report.pending, [rel(1)]);
  } finally {
    fs.writeFileSync(file, original);
  }
});

test('an empty file has no chunks, and that is not drift', async () => {
  const empty = path.join(root, 'docs', 'empty.md');
  fs.writeFileSync(empty, '');
  try {
    const store = await indexed();
    const { state } = loadIndexState();
    assert.ok(state.files['docs/empty.md'], 'the ledger records it');
    const report = await verifyIndex({ store });
    assert.deepEqual(report.missing, []);
    assert.equal(report.drift, false);
  } finally {
    fs.rmSync(empty);
  }
});

test('verify finds missing, orphaned, mismatched and mixed files; --fix repairs them', async () => {
  const store = await indexed();
  const idsOf = (p: string) => [...store.rows].filter(([, c]) => c.filePath === p).map(([id]) => id);

  // missing: the collection lost f01's chunks.
  await store.deleteFiles([rel(1)]);
  // orphaned: chunks for a file that no longer exists, and for one the ledger forgot.
  const ghost = { ...store.rows.get(idsOf(rel(0))[0])!, id: 'ghost1', filePath: 'docs/ghost.md' };
  await store.upsert([ghost], [[1, 0, 0]], 'a'.repeat(64));
  const ledger = JSON.parse(fs.readFileSync(CONFIG.stateFile, 'utf-8'));
  delete ledger.files[rel(2)];
  fs.writeFileSync(CONFIG.stateFile, JSON.stringify(ledger));
  // mismatched: f03's rows hold another version than the ledger says.
  for (const id of idsOf(rel(3))) store.hashes.set(id, 'b'.repeat(64));
  // mixed: one of f04's chunks is from another version.
  store.hashes.set(idsOf(rel(4))[0], 'c'.repeat(64));

  const report = await verifyIndex({ store });
  assert.equal(report.drift, true);
  assert.deepEqual(report.missing, [rel(1)]);
  assert.deepEqual(report.orphaned, [rel(2), 'docs/ghost.md']);
  assert.deepEqual(report.mismatched, [rel(3)]);
  assert.deepEqual(report.mixed, [rel(4)]);
  assert.match(formatReport(report), /DRIFT/);

  const restore = quiet();
  const embed = fakeEmbed();
  try {
    await fixDrift(report, { store, embed: embed.fn, cache: null, quiet: true });
  } finally {
    restore();
  }
  const after = await verifyIndex({ store });
  assert.equal(after.drift, false, formatReport(after));
  assert.deepEqual(store.keys(), await expectedKeys(), 'the ghost is gone and every file is whole');
  for (const [id, c] of store.rows) assert.equal(store.hashes.get(id), fileHash(c.filePath));
  // Only the drifted files were re-indexed (f01, f02, f03, f04: 2 chunks each).
  assert.equal(embed.count(), 8);
});

test('cache seed copies the collection\'s vectors, so a full rebuild embeds nothing', async () => {
  const vec = (t: string) => [t.length, 7, 1];
  resetLedger();
  const store = new FakeStore();
  await runIndexer({ store, embed: fakeEmbed({ vector: vec }).fn, quiet: true, cache: null });

  const cache = (await openEmbedCache(path.join(root, '.state', 'cache', 'seed.db')))!;
  try {
    const settings = { embeddingModel: CONFIG.embeddingModel, documentPrefix: CONFIG.documentPrefix };
    // A vector the cache already has is kept, not replaced by the collection's.
    const first = [...store.rows.values()][0].content;
    cache.putMany(settings, [first], [[9, 9, 9]]);
    const n = await seedCache(cache, settings, (onBatch) => store.scanVectors(onBatch));
    assert.equal(n, store.rows.size);
    assert.deepEqual(cache.getMany(settings, [first])[0], [9, 9, 9]);

    const embed = fakeEmbed({ vector: vec });
    const run = await runIndexer({ store, embed: embed.fn, quiet: true, cache, full: true });
    assert.equal(embed.count(), 0, 'the rebuild embeds nothing');
    assert.equal(run.chunksStored, store.rows.size);
    for (const id of store.rows.keys()) assert.ok(store.hashes.get(id), 'the rebuilt rows carry file hashes');
  } finally {
    cache.close();
  }
});
