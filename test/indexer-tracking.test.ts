// Issue #9: the indexer tracks files by contents, saves its ledger after every batch, replaces
// one file at a time, and migrates the pre-0.5 ledger. Milvus and Ollama are faked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { FakeStore, fakeEmbed } from './helpers/fakes.js';

// CONFIG resolves from process.cwd() at import time: set up the project first.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'csearch-track-'));
process.env.CODESEARCH_LOCK_DIR = path.join(root, '.locks');
fs.writeFileSync(path.join(root, '.codesearchrc.json'), JSON.stringify({ indexDirs: ['docs'], collectionName: 'track_test', embeddingCache: false }));
fs.writeFileSync(path.join(root, '.gitignore'), '.locks\n.search-index-state*.json\n');
fs.mkdirSync(path.join(root, 'docs'));

const para = (n: string) => `This paragraph about ${n} is long enough to be a chunk of its own in the markdown chunker, which wants over thirty tokens.`;
function doc(name: string, extra = '') {
  return `# ${name}\n\n${para(name + ' intro')}\n\n## Usage\n\n${para(name + ' usage')}${extra}\n\n## Notes\n\n${para(name + ' notes')}\n`;
}
const FILES = 20; // 3 chunks each: 60 chunks, 3 embed batches
for (let i = 0; i < FILES; i++) fs.writeFileSync(path.join(root, 'docs', `f${String(i).padStart(2, '0')}.md`), doc(`file ${i}`));

const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' }).toString();
git('init', '-q', '-b', 'main');
git('-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.');
git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
process.chdir(root);

const { runIndexer, replaceFile } = await import('../src/indexer.js');
const { walkFiles } = await import('../src/walker.js');
const { chunkFile } = await import('../src/chunker.js');
const { CONFIG } = await import('../src/config.js');


async function expectedKeys() {
  return (await walkFiles()).flatMap((f) => chunkFile(f).map((c) => `${c.filePath}:${c.startLine}-${c.endLine}`)).sort();
}

async function index(store: FakeStore, embed = fakeEmbed(), extra: Record<string, unknown> = {}) {
  const result = await runIndexer({ store, embed: embed.fn, quiet: true, ...extra });
  return { result, embedded: embed.count() };
}

function resetLedger() {
  fs.rmSync(CONFIG.stateFile, { force: true });
  fs.rmSync(CONFIG.legacyStateFile, { force: true });
}

test('the ledger is per collection', () => {
  assert.equal(path.basename(CONFIG.stateFile), '.search-index-state.track_test.json');
});

test('a second run with nothing changed embeds and hashes nothing', async () => {
  resetLedger();
  const store = new FakeStore();
  const first = await index(store);
  assert.equal(first.embedded, FILES * 3);
  assert.deepEqual(store.keys(), await expectedKeys());
  const second = await index(store);
  assert.equal(second.embedded, 0);
  assert.equal(second.result.filesHashed, 0);
});

test('switching branch and back re-embeds 0 chunks', async () => {
  resetLedger();
  const store = new FakeStore();
  await index(store);
  const before = fs.statSync(path.join(root, 'docs', 'f03.md')).mtimeMs;

  git('checkout', '-q', '-b', 'other');
  fs.writeFileSync(path.join(root, 'docs', 'f03.md'), doc('file 3', '\nChanged on the other branch.'));
  fs.writeFileSync(path.join(root, 'docs', 'f04.md'), doc('file 4', '\nAlso changed.'));
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qam', 'other');
  git('checkout', '-q', 'main');
  // Checkout rewrote both files with their old contents. Make sure the mtime really moved,
  // so the test exercises hashing rather than the mtime pre-check.
  const p = path.join(root, 'docs', 'f03.md');
  if (fs.statSync(p).mtimeMs === before) fs.utimesSync(p, new Date(), new Date(Date.now() + 2000));

  const run = await index(store);
  assert.equal(run.embedded, 0, 'a branch round trip must not embed anything');
  assert.ok(run.result.filesHashed >= 2, `expected the rewritten files to be hashed, got ${run.result.filesHashed}`);
  assert.deepEqual(store.keys(), await expectedKeys());
  // And the touched files' new mtimes are recorded, so the next run doesn't even hash them.
  assert.equal((await index(store)).result.filesHashed, 0);
});

test('an edited file is replaced: new chunks in, moved chunks out, nothing stale', async () => {
  resetLedger();
  const store = new FakeStore();
  await index(store);
  const file = path.join(root, 'docs', 'f05.md');
  const original = fs.readFileSync(file, 'utf-8');
  try {
    // Lines at the top move every chunk's start line, so every id changes.
    fs.writeFileSync(file, `Intro line\nanother\nand another\n\n${original}`);
    const run = await index(store);
    assert.equal(run.result.filesIndexed, 1);
    assert.deepEqual(store.keys(), await expectedKeys());
  } finally {
    fs.writeFileSync(file, original);
  }
});

test('replaceFile inserts the new chunks before deleting the old ones', async () => {
  const store = new FakeStore();
  const mk = (id: string, start: number) => ({
    id, content: 'x', filePath: 'docs/a.md', language: 'markdown', module: 'docs',
    chunkType: 'section', symbolName: '', startLine: start, endLine: start, lastModified: '',
  });
  await store.upsert([mk('old1', 1), mk('keep', 5)]);
  store.ops = [];
  const realDelete = store.deleteIds.bind(store);
  let rowsAtDelete = -1;
  store.deleteIds = async (ids) => {
    rowsAtDelete = (await store.idsForFile('docs/a.md')).length;
    return realDelete(ids);
  };
  await replaceFile(store, 'docs/a.md', [mk('new1', 2), mk('keep', 5)], [[1], [1]]);
  assert.deepEqual(store.ops, ['upsert docs/a.md', 'deleteIds 1']);
  assert.equal(rowsAtDelete, 3, 'old and new chunks are both present until the old ones go');
  assert.deepEqual([...store.rows.keys()].sort(), ['keep', 'new1']);
});

test('a run killed mid-way resumes without duplicates or a restart from zero', async () => {
  resetLedger();
  const store = new FakeStore();
  // The second embed call throws: batch 1 is stored and saved, batch 2 is lost.
  const crashing = fakeEmbed({ failOnCall: 2 });
  await assert.rejects(index(store, crashing), /simulated crash/);
  const doneFirst = crashing.count();
  assert.ok(doneFirst > 0 && doneFirst < FILES * 3);
  const ledger = JSON.parse(fs.readFileSync(CONFIG.stateFile, 'utf-8'));
  assert.ok(Object.keys(ledger.files).length > 0, 'the ledger was saved after the first batch');

  const resumed = await index(store);
  assert.equal(resumed.embedded, FILES * 3 - doneFirst, 'only what was not done is embedded');
  assert.deepEqual(store.keys(), await expectedKeys(), 'no duplicates, nothing missing');
});

test('a resume after rows were written but the ledger was not still leaves no duplicates', async () => {
  resetLedger();
  const store = new FakeStore();
  await index(store);
  // As if the process died after upserting a batch but before saving: forget the ledger.
  resetLedger();
  fs.writeFileSync(CONFIG.stateFile, JSON.stringify({ version: 2, collectionName: 'track_test', lastIndexedAt: '', files: {} }));
  await index(store);
  assert.deepEqual(store.keys(), await expectedKeys());
});

test('shouldStop ends the run at the next batch and the next run finishes the job', async () => {
  resetLedger();
  const store = new FakeStore();
  let checks = 0;
  const first = await index(store, fakeEmbed(), { shouldStop: () => ++checks > 1 });
  assert.equal(first.result.stopped, true);
  assert.ok(first.embedded > 0 && first.embedded < FILES * 3);
  const second = await index(store);
  assert.equal(first.embedded + second.embedded, FILES * 3);
  assert.deepEqual(store.keys(), await expectedKeys());
});

test('a file that changes between the scan and its batch is skipped, not embedded stale', async () => {
  resetLedger();
  const store = new FakeStore();
  await index(store);
  const a = path.join(root, 'docs', 'f10.md');
  const original = fs.readFileSync(a, 'utf-8');
  try {
    fs.writeFileSync(a, doc('file 10', '\nFirst edit.'));
    let first = true;
    const run = await index(store, fakeEmbed(), {
      shouldStop: () => {
        if (first) fs.writeFileSync(a, doc('file 10', '\nSecond edit, after the scan.'));
        first = false;
        return false;
      },
    });
    assert.equal(run.result.filesSkipped, 1);
    assert.equal(run.embedded, 0);
    const next = await index(store);
    assert.equal(next.result.filesIndexed, 1, 'the next run takes it');
  } finally {
    fs.writeFileSync(a, original);
  }
});

test('the pre-0.5 ledger is read once as a migration and never written', async () => {
  resetLedger();
  const store = new FakeStore();
  await index(store);
  // Rebuild the old format from the files as they are: relativePath -> mtime ISO.
  const legacy = { lastIndexedAt: 'x', fileHashes: Object.fromEntries((await walkFiles()).map((f) => [f.relativePath, f.lastModified])) };
  fs.rmSync(CONFIG.stateFile);
  fs.writeFileSync(CONFIG.legacyStateFile, JSON.stringify(legacy));
  const legacyBefore = fs.readFileSync(CONFIG.legacyStateFile, 'utf-8');

  const run = await index(store);
  assert.equal(run.embedded, 0, 'files whose mtime matches the old ledger are not re-embedded');
  assert.equal(fs.readFileSync(CONFIG.legacyStateFile, 'utf-8'), legacyBefore, 'the legacy file is untouched');
  const ledger = JSON.parse(fs.readFileSync(CONFIG.stateFile, 'utf-8'));
  assert.equal(ledger.version, 2);
  assert.ok(Object.values(ledger.files).every((r: any) => /^[0-9a-f]{64}$/.test(r.hash)), 'every migrated record gained a content hash');
});

/** A pre-0.5 ledger that lists every file, as left behind by an old collection. */
async function writeLegacyLedger() {
  const fileHashes = Object.fromEntries((await walkFiles()).map((f) => [f.relativePath, f.lastModified]));
  fs.writeFileSync(CONFIG.legacyStateFile, JSON.stringify({ lastIndexedAt: 'x', fileHashes }));
}

// The ledger described the old collection, but the new one already held some files (another
// worktree had started it), so it wasn't "empty" and every other file was skipped for good.
for (const withHash of [true, false]) {
  test(`a pre-0.5 ledger does not hide files a part-filled collection lacks (file_hash: ${withHash})`, async () => {
    resetLedger();
    const store = new FakeStore();
    store.withHash = withHash;
    await index(store);
    const kept = ['docs/f00.md', 'docs/f01.md'];
    await store.deleteFiles((await walkFiles()).map((f) => f.relativePath).filter((p) => !kept.includes(p)));
    fs.rmSync(CONFIG.stateFile);
    await writeLegacyLedger();

    const run = await index(store);
    assert.deepEqual(store.keys(), await expectedKeys(), 'every file is in the collection');
    assert.equal(run.result.filesIndexed, FILES - kept.length, 'and only the missing ones were embedded');
    assert.equal((await index(store)).embedded, 0);
  });
}

test('a ledger for an empty collection is ignored (new collection beside an old ledger)', async () => {
  resetLedger();
  await index(new FakeStore());
  const fresh = new FakeStore();
  const run = await index(fresh);
  assert.equal(run.embedded, FILES * 3);
  assert.deepEqual(fresh.keys(), await expectedKeys());
});

test('a corrupt or half-written temp file does not break the next run', async () => {
  resetLedger();
  const store = new FakeStore();
  await index(store);
  fs.writeFileSync(`${CONFIG.stateFile}.99999.tmp`, '{"half');
  assert.equal((await index(store)).embedded, 0);
});
