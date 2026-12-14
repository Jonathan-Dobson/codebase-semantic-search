// Issue #9 addendum: the watcher waits for git, keeps one "rescan needed" flag, and stops a run
// that the tree has moved past. Real chokidar and a real git repo; Milvus and Ollama are faked.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { FakeStore, fakeEmbed, waitFor } from './helpers/fakes.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'csearch-watch-'));
process.env.CODESEARCH_LOCK_DIR = path.join(root, '.locks');
fs.writeFileSync(path.join(root, '.codesearchrc.json'), JSON.stringify({ indexDirs: ['docs'], collectionName: 'watch_test', embeddingCache: false }));
fs.writeFileSync(path.join(root, '.gitignore'), '.locks\n.search-index-state*.json\n');
fs.mkdirSync(path.join(root, 'docs'));
const para = (n: string) => `This paragraph about ${n} is long enough to be a chunk of its own in the markdown chunker, which wants over thirty tokens.`;
const doc = (name: string, extra = '') => `# ${name}\n\n${para(name + ' intro')}${extra}\n\n## Usage\n\n${para(name + ' usage')}\n`;
const FILES = 30; // 2 chunks each: 60 chunks, 3 embed batches
for (let i = 0; i < FILES; i++) fs.writeFileSync(path.join(root, 'docs', `f${String(i).padStart(2, '0')}.md`), doc(`file ${i}`));
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, stdio: 'pipe' }).toString();
git('init', '-q', '-b', 'main');
git('add', '.');
git('commit', '-qm', 'init');
// A branch whose files differ from main's.
git('checkout', '-q', '-b', 'other');
for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(root, 'docs', `f${String(i).padStart(2, '0')}.md`), doc(`file ${i}`, ' Other branch.'));
git('commit', '-qam', 'other');
git('checkout', '-q', 'main');
process.chdir(root);

const { startWatcher } = await import('../src/watcher.js');
const { runIndexer } = await import('../src/indexer.js');
const { walkFiles } = await import('../src/walker.js');
const { chunkFile } = await import('../src/chunker.js');
const { CONFIG } = await import('../src/config.js');
const { readLock } = await import('../src/lock.js');

const log = console.log;
console.log = () => {};
after(() => {
  console.log = log;
});

async function expectedKeys() {
  return (await walkFiles()).flatMap((f) => chunkFile(f).map((c) => `${c.filePath}:${c.startLine}-${c.endLine}`)).sort();
}

const store = new FakeStore();
await runIndexer({ store, embed: fakeEmbed().fn, quiet: true });

const TIMING = { debounceMs: 200, gitSettleMs: 1200, gitPollMs: 50 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('the watcher holds the collection lock while it runs', async () => {
  const w = await startWatcher({ ...TIMING, quiet: true, store, embed: fakeEmbed().fn });
  try {
    assert.equal(readLock(CONFIG.lockFile)?.command, 'codesearch watch');
  } finally {
    await w.close();
  }
  assert.equal(fs.existsSync(CONFIG.lockFile), false);
});

test('switching to a branch and straight back gives one run that embeds 0 chunks', async () => {
  const embed = fakeEmbed();
  const runs: any[] = [];
  const w = await startWatcher({ ...TIMING, quiet: true, store, embed: embed.fn, onRun: (r) => runs.push(r) });
  try {
    git('checkout', '-q', 'other');
    await sleep(300); // events from the first switch arrive and debounce...
    git('checkout', '-q', 'main');
    await waitFor(() => runs.length >= 1, 10000, 'a run');
    await sleep(TIMING.gitSettleMs + 800);
    await w.idle();
    assert.equal(runs.length, 1, 'one run, after the second switch settled');
    assert.equal(embed.count(), 0);
    assert.deepEqual(store.keys(), await expectedKeys());
  } finally {
    await w.close();
  }
});

test('no run starts while .git/index.lock exists', async () => {
  const runs: any[] = [];
  const w = await startWatcher({ ...TIMING, quiet: true, store, embed: fakeEmbed().fn, onRun: (r) => runs.push(r) });
  const lock = path.join(root, '.git', 'index.lock');
  const file = path.join(root, 'docs', 'f20.md');
  const original = fs.readFileSync(file, 'utf-8');
  try {
    fs.writeFileSync(lock, '');
    fs.writeFileSync(file, doc('file 20', ' Edited while git was busy.'));
    await sleep(TIMING.debounceMs + TIMING.gitSettleMs + 1500);
    assert.equal(runs.length, 0, 'held back while the lock exists');
    fs.rmSync(lock);
    await waitFor(() => runs.length >= 1, 10000, 'a run after the lock went');
    await w.idle();
    assert.equal(runs[0].filesIndexed, 1);
  } finally {
    fs.rmSync(lock, { force: true });
    fs.writeFileSync(file, original);
    await w.idle();
    await w.close();
  }
});

test('a branch switch during a long run stops it within one batch; the next run resumes without duplicates', async () => {
  const embed = fakeEmbed({ delayMs: 400 });
  const runs: any[] = [];
  const w = await startWatcher({ ...TIMING, quiet: true, store, embed: embed.fn, onRun: (r) => runs.push(r) });
  try {
    // Switch to `other` and let the run start embedding its 10 changed files (20 chunks)...
    git('checkout', '-q', 'other');
    // ...and add more work so the run spans several batches.
    for (let i = 0; i < FILES; i++) fs.appendFileSync(path.join(root, 'docs', `f${String(i).padStart(2, '0')}.md`), '\nMore text.\n');
    await waitFor(() => embed.calls() >= 1, 10000, 'the run to start embedding');
    const callsAtSwitch = embed.calls();
    git('checkout', '-q', '.');
    git('checkout', '-q', 'main');
    await waitFor(() => runs.length >= 1, 10000, 'the first run to end');
    // It ends early one of two ways: shouldStop between batches, or by skipping files whose
    // contents no longer match its scan. Either way it embeds no more than the batch in flight.
    assert.ok(runs[0].stopped || runs[0].filesSkipped > 0, `the first run ended early: ${JSON.stringify(runs[0])}`);
    assert.ok(embed.calls() <= callsAtSwitch + 1, 'it stopped within one batch');
    await waitFor(() => runs.length >= 2, 15000, 'the follow-up run');
    await w.idle();
    assert.deepEqual(store.keys(), await expectedKeys(), 'the index matches main exactly: no duplicates, nothing stale');
    const ledger = JSON.parse(fs.readFileSync(CONFIG.stateFile, 'utf-8'));
    assert.equal(Object.keys(ledger.files).length, FILES);
  } finally {
    await w.close();
  }
});
