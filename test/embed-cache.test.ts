// Issue #9, proposal 2: the embedding cache. Vectors are looked up by
// sha256(model + "\0" + documentPrefix + "\0" + text) before anything is sent to the model.
// Milvus and Ollama are faked; the cache is a real SQLite file in a temp folder.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { FakeStore, fakeEmbed, waitFor } from './helpers/fakes.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'csearch-cache-'));
process.env.CODESEARCH_LOCK_DIR = path.join(root, '.locks');
process.env.CODESEARCH_CACHE_DIR = path.join(root, '.cache');
for (const k of ['EMBEDDING_MODEL', 'EMBEDDING_DOCUMENT_PREFIX', 'EMBEDDING_QUERY_PREFIX', 'CODESEARCH_EMBEDDING_CACHE', 'CODESEARCH_WATCH_BRANCH']) delete process.env[k];
fs.writeFileSync(path.join(root, '.codesearchrc.json'), JSON.stringify({ indexDirs: ['docs'], collectionName: 'cache_test' }));
fs.writeFileSync(path.join(root, '.gitignore'), '.locks\n.cache\n.search-index-state*.json\n');
fs.mkdirSync(path.join(root, 'docs'));
const para = (n: string) => `This paragraph about ${n} is long enough to be a chunk of its own in the markdown chunker, which wants over thirty tokens.`;
const doc = (name: string, extra = '') => `# ${name}\n\n${para(name + ' intro')}${extra}\n\n## Usage\n\n${para(name + ' usage')}\n`;
const FILES = 30; // 2 chunks each: 60 chunks
for (let i = 0; i < FILES; i++) fs.writeFileSync(path.join(root, 'docs', `f${String(i).padStart(2, '0')}.md`), doc(`file ${i}`));
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, stdio: 'pipe' }).toString();
git('init', '-q', '-b', 'main');
git('add', '.');
git('commit', '-qm', 'init');
// A branch where 10 files differ from main (their intro chunk changes).
git('checkout', '-q', '-b', 'other');
for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(root, 'docs', `f${String(i).padStart(2, '0')}.md`), doc(`file ${i}`, ' Other branch.'));
git('commit', '-qam', 'other');
git('checkout', '-q', 'main');
process.chdir(root);

const { runIndexer } = await import('../src/indexer.js');
const { startWatcher } = await import('../src/watcher.js');
const { walkFiles } = await import('../src/walker.js');
const { chunkFile } = await import('../src/chunker.js');
const { CONFIG } = await import('../src/config.js');
const { openEmbedCache, cacheKey } = await import('../src/embed-cache.js');

const log = console.log;
console.log = () => {};
after(() => {
  console.log = log;
});

const TOTAL = FILES * 2;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function expectedKeys() {
  return (await walkFiles()).flatMap((f) => chunkFile(f).map((c) => `${c.filePath}:${c.startLine}-${c.endLine}`)).sort();
}

/** A vector that says which model and prefix made it, so a reused vector is visible. */
const tagged = () => {
  const tag = `${CONFIG.embeddingModel}|${CONFIG.documentPrefix}`;
  return (t: string) => [tag.length, t.length, tag.charCodeAt(0)];
};

function resetAll() {
  fs.rmSync(CONFIG.stateFile, { force: true });
  fs.rmSync(path.dirname(CONFIG.cacheFile), { recursive: true, force: true });
}

async function index(store: FakeStore, extra: Record<string, unknown> = {}) {
  const embed = fakeEmbed({ vector: tagged() });
  const result = await runIndexer({ store, embed: embed.fn, quiet: true, ...extra });
  return { result, embedded: embed.count() };
}

test('the cache lives outside the project, keyed by collection', () => {
  assert.equal(CONFIG.cacheFile, path.join(root, '.cache', 'cache_test.db'));
  assert.equal(CONFIG.embeddingCache, true);
});

test('the key depends on model, prefix and text; a tagless model name is :latest', () => {
  const base = { embeddingModel: 'nomic-embed-text', documentPrefix: 'search_document: ' };
  const k = cacheKey(base, 'hello').toString('hex');
  assert.notEqual(cacheKey({ ...base, embeddingModel: 'embeddinggemma' }, 'hello').toString('hex'), k);
  assert.notEqual(cacheKey({ ...base, documentPrefix: '' }, 'hello').toString('hex'), k);
  assert.notEqual(cacheKey(base, 'hello!').toString('hex'), k);
  assert.equal(cacheKey({ ...base, embeddingModel: 'nomic-embed-text:latest' }, 'hello').toString('hex'), k);
  // The separator keeps model/prefix/text boundaries apart.
  assert.notEqual(
    cacheKey({ embeddingModel: 'a', documentPrefix: 'b' }, 'c').toString('hex'),
    cacheKey({ embeddingModel: 'a', documentPrefix: '' }, 'bc').toString('hex'),
  );
});

test('vectors round-trip as float32; a failed embed (null) is not cached', async () => {
  const cache = (await openEmbedCache(path.join(root, '.cache', 'unit.db')))!;
  try {
    const s = { embeddingModel: 'm', documentPrefix: 'p: ' };
    cache.putMany(s, ['a', 'b'], [[0.5, -0.25, 1 / 3], null]);
    const [a, b, c] = cache.getMany(s, ['a', 'b', 'c']);
    assert.equal(a!.length, 3);
    assert.deepEqual(a!.slice(0, 2), [0.5, -0.25]);
    assert.ok(Math.abs(a![2] - 1 / 3) < 1e-7);
    assert.equal(b, null);
    assert.equal(c, null);
    assert.equal(cache.getMany({ ...s, embeddingModel: 'other' }, ['a'])[0], null);
    assert.equal(cache.stats().entries, 1);
  } finally {
    cache.close();
  }
});

test('prune drops the least recently used vectors first', async () => {
  const cache = (await openEmbedCache(path.join(root, '.cache', 'prune.db')))!;
  try {
    const s = { embeddingModel: 'm', documentPrefix: '' };
    const v = Array.from({ length: 256 }, () => 0.1); // 1 KiB each
    for (const t of ['old', 'mid', 'new']) {
      cache.putMany(s, [t], [v]);
      await sleep(5);
    }
    await sleep(5);
    cache.getMany(s, ['old']); // used now: the most recent
    const perRow = cache.size() / 3;
    const removed = cache.prune(Math.floor(perRow * 2));
    assert.equal(removed, 1);
    const [old, mid, nu] = cache.getMany(s, ['old', 'mid', 'new']);
    assert.ok(old && nu, 'recently used entries stay');
    assert.equal(mid, null, 'the least recently used entry went');
    assert.equal(cache.prune(0, { vacuum: true }), 2);
    assert.equal(cache.stats().entries, 0);
  } finally {
    cache.close();
  }
});

test('re-indexing after the collection is dropped is served from the cache', async () => {
  resetAll();
  const store = new FakeStore();
  const first = await index(store);
  assert.equal(first.embedded, TOTAL);
  assert.equal(first.result.chunksEmbedded, TOTAL);
  assert.equal(first.result.chunksCached, 0);
  const vectorsBefore = new Map(store.vectors);

  // The collection is gone (dropped in Milvus); the ledger says otherwise, so the run notices
  // the empty collection and indexes everything.
  await store.drop();
  const again = await index(store);
  assert.equal(again.embedded, 0, 'no embed calls');
  assert.equal(again.result.chunksCached, TOTAL);
  assert.equal(again.result.chunksStored, TOTAL);
  assert.deepEqual(store.keys(), await expectedKeys());
  for (const [id, v] of vectorsBefore) {
    const got = store.vectors.get(id)!;
    assert.deepEqual(got.map((x) => Math.fround(x)), v.map((x) => Math.fround(x)), `vector for ${id} came back unchanged`);
  }

  // So does `index --full`.
  const full = await index(store, { full: true });
  assert.equal(full.embedded, 0);
  assert.equal(full.result.chunksStored, TOTAL);
});

test('--no-cache (cache: null) embeds everything and leaves the cache alone', async () => {
  resetAll();
  const store = new FakeStore();
  const run = await index(store, { cache: null });
  assert.equal(run.embedded, TOTAL);
  assert.equal(fs.existsSync(CONFIG.cacheFile), false);
});

test('a different model or prefix does not reuse the other one\'s vectors; switching back is free', async () => {
  resetAll();
  const saved = { model: CONFIG.embeddingModel, prefix: CONFIG.documentPrefix };
  const rebuild = async () => {
    // A model change means a new (or rebuilt) collection: start from an empty store and ledger.
    fs.rmSync(CONFIG.stateFile, { force: true });
    const store = new FakeStore();
    return { store, ...(await index(store)) };
  };
  const tagOf = (store: FakeStore) => new Set([...store.vectors.values()].map((v) => `${v[0]}:${v[2]}`));
  try {
    const nomic = await rebuild();
    assert.equal(nomic.embedded, TOTAL);

    CONFIG.embeddingModel = 'embeddinggemma';
    CONFIG.documentPrefix = 'title: none | text: ';
    const gemma = await rebuild();
    assert.equal(gemma.embedded, TOTAL, 'every chunk is embedded again with the new model');
    assert.equal(gemma.result.chunksCached, 0);
    assert.deepEqual(tagOf(gemma.store), new Set([`${'embeddinggemma|title: none | text: '.length}:${'e'.charCodeAt(0)}`]),
      'only the new model\'s vectors are stored');

    // Same model, different prefix: also a miss.
    CONFIG.documentPrefix = '';
    const noPrefix = await rebuild();
    assert.equal(noPrefix.embedded, TOTAL, 'a different prefix is a different vector');

    // Back to the first model: both models' vectors are kept, so this is all lookups.
    CONFIG.embeddingModel = saved.model;
    CONFIG.documentPrefix = saved.prefix;
    const back = await rebuild();
    assert.equal(back.embedded, 0);
    assert.deepEqual(tagOf(back.store), tagOf(nomic.store));

    const cache = (await openEmbedCache(CONFIG.cacheFile))!;
    try {
      assert.equal(cache.stats().entries, TOTAL * 3);
    } finally {
      cache.close();
    }
  } finally {
    CONFIG.embeddingModel = saved.model;
    CONFIG.documentPrefix = saved.prefix;
  }
});

test('two branch switches more than 3 s apart: the second embeds nothing', async () => {
  resetAll();
  const store = new FakeStore();
  await index(store); // main is indexed and cached
  const embed = fakeEmbed({ vector: tagged() });
  const runs: any[] = [];
  // Default GIT_SETTLE_MS (3 s): the first switch gets its own run only after 3 s of quiet,
  // so the switches below are more than 3 s apart and each gets its own run.
  const w = await startWatcher({ debounceMs: 200, gitPollMs: 50, quiet: true, store, embed: embed.fn, onRun: (r) => runs.push(r) });
  try {
    const t0 = Date.now();
    git('checkout', '-q', 'other');
    await waitFor(() => runs.length >= 1, 15000, 'the run for the first switch');
    await w.idle();
    assert.equal(runs.length, 1);
    assert.equal(runs[0].filesIndexed, 10);
    assert.ok(runs[0].chunksEmbedded > 0, 'the first switch embeds the text main never had');
    const afterFirst = embed.count();

    git('checkout', '-q', 'main');
    assert.ok(Date.now() - t0 > 3000, 'the switches are more than 3 s apart');
    await waitFor(() => runs.length >= 2, 15000, 'the run for the second switch');
    await w.idle();
    assert.equal(embed.count(), afterFirst, 'the second switch embeds nothing');
    assert.equal(runs[1].chunksEmbedded, 0);
    assert.equal(runs[1].filesIndexed, 10);
    assert.equal(runs[1].chunksCached, runs[1].chunksStored);
    assert.ok(runs[1].chunksCached > 0);
    assert.deepEqual(store.keys(), await expectedKeys());

    // And a third: `other` is cached too now.
    git('checkout', '-q', 'other');
    await waitFor(() => runs.length >= 3, 15000, 'the run for the third switch');
    await w.idle();
    assert.equal(embed.count(), afterFirst);
    git('checkout', '-q', 'main');
    await waitFor(() => runs.length >= 4, 15000, 'the run for the fourth switch');
    await w.idle();
    assert.equal(embed.count(), afterFirst);
    assert.deepEqual(store.keys(), await expectedKeys());
  } finally {
    await w.close();
  }
});

test('watchBranch: no runs while HEAD is on another branch; one rescan on coming back', async () => {
  resetAll();
  const store = new FakeStore();
  await index(store);
  const embed = fakeEmbed({ vector: tagged() });
  const runs: any[] = [];
  const TIMING = { debounceMs: 200, gitSettleMs: 800, gitPollMs: 50 };
  const w = await startWatcher({ ...TIMING, quiet: true, store, embed: embed.fn, watchBranch: 'main', onRun: (r) => runs.push(r) });
  try {
    git('checkout', '-q', 'other');
    await sleep(TIMING.gitSettleMs + 1500);
    await w.idle();
    assert.equal(runs.length, 0, 'off watchBranch: nothing indexed');
    git('checkout', '-q', 'main');
    await waitFor(() => runs.length >= 1, 10000, 'a run back on main');
    await sleep(TIMING.gitSettleMs + 500);
    await w.idle();
    assert.equal(runs.length, 1);
    assert.equal(embed.count(), 0, 'the index still pictures main, so nothing to embed');
    assert.deepEqual(store.keys(), await expectedKeys());
  } finally {
    await w.close();
  }
});
