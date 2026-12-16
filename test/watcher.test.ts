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
process.env.CODESEARCH_TRACK_DIR = path.join(root, '.tracking');
fs.writeFileSync(path.join(root, '.codesearchrc.json'), JSON.stringify({ indexDirs: ['docs'], collectionName: 'watch_test', embeddingCache: false }));
fs.writeFileSync(path.join(root, '.gitignore'), '.locks\n.tracking\n.search-index-state*.json\n');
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
const { runTrack } = await import('../src/track.js');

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
// The watcher only reindexes for a tracked branch (track.test.ts covers the untracked case).
await runTrack({ branch: 'main', yes: true, noIndex: true, store, log: () => {}, quiet: true });

const TIMING = { debounceMs: 200, gitSettleMs: 1200, gitPollMs: 50 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('the watcher holds the collection lock while it runs', async () => {
  const w = await startWatcher({ ...TIMING, catchUpOnStart: false, quiet: true, store, embed: fakeEmbed().fn });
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
  const w = await startWatcher({ ...TIMING, catchUpOnStart: false, quiet: true, store, embed: embed.fn, onRun: (r) => runs.push(r) });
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
  const w = await startWatcher({ ...TIMING, catchUpOnStart: false, quiet: true, store, embed: fakeEmbed().fn, onRun: (r) => runs.push(r) });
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

test('leaving the tracked branch during a long run stops it within one batch; the catch-up resumes without duplicates', async () => {
  const embed = fakeEmbed({ delayMs: 400 });
  const runs: any[] = [];
  const w = await startWatcher({ ...TIMING, catchUpOnStart: false, quiet: true, store, embed: embed.fn, onRun: (r) => runs.push(r) });
  const originals = Array.from({ length: FILES }, (_, i) => fs.readFileSync(path.join(root, 'docs', `f${String(i).padStart(2, '0')}.md`), 'utf-8'));
  try {
    // Edit every file on main so the run spans several batches (60 chunks, 3 batches)...
    for (let i = 0; i < FILES; i++) fs.appendFileSync(path.join(root, 'docs', `f${String(i).padStart(2, '0')}.md`), '\nMore text.\n');
    await waitFor(() => embed.calls() >= 1, 10000, 'the run to start embedding');
    const callsAtSwitch = embed.calls();
    // ...then leave main for a new branch at the same commit: the files stay as they are,
    // only HEAD moves, so it's the branch change (not a file change) that stops the run.
    git('checkout', '-q', '-b', 'side');
    await waitFor(() => runs.length >= 1, 10000, 'the first run to end');
    assert.ok(runs[0].stopped, `the first run stopped: ${JSON.stringify(runs[0])}`);
    assert.ok(embed.calls() <= callsAtSwitch + 1, 'it stopped within one batch');
    await sleep(TIMING.gitSettleMs + 1000);
    assert.equal(runs.length, 1, 'paused on side');

    git('checkout', '-q', 'main');
    await waitFor(() => runs.length >= 2, 15000, 'the catch-up run');
    await w.idle();
    assert.equal(runs[1].stopped, false);
    assert.deepEqual(store.keys(), await expectedKeys(), 'no duplicates, nothing stale');
    const ledger = JSON.parse(fs.readFileSync(CONFIG.stateFile, 'utf-8'));
    assert.equal(Object.keys(ledger.files).length, FILES);
  } finally {
    originals.forEach((t, i) => fs.writeFileSync(path.join(root, 'docs', `f${String(i).padStart(2, '0')}.md`), t));
    git('checkout', '-q', 'main');
    await sleep(TIMING.debounceMs + TIMING.gitSettleMs + 500);
    await w.idle();
    await w.close();
  }
});

test('catch-up on start: a file changed while no watcher ran is indexed once it starts', async () => {
  const file = path.join(root, 'docs', 'f20.md');
  const original = fs.readFileSync(file, 'utf-8');
  // Changed while nothing watched (a pull before a reboot, say).
  fs.writeFileSync(file, doc('file 20', ' Changed while no watcher ran.'));
  const runs: any[] = [];
  const w = await startWatcher({ ...TIMING, quiet: true, store, embed: fakeEmbed().fn, onRun: (r) => runs.push(r) });
  try {
    await waitFor(() => runs.length >= 1, 10000, 'the catch-up run');
    await w.idle();
    assert.equal(runs.length, 1, 'one catch-up run, with no file event');
    assert.equal(runs[0].filesIndexed, 1);
    assert.deepEqual(store.keys(), await expectedKeys());
  } finally {
    await w.close();
    fs.writeFileSync(file, original);
    await runIndexer({ store, embed: fakeEmbed().fn, quiet: true });
  }
});

test('catch-up on start with nothing changed embeds nothing', async () => {
  const embed = fakeEmbed();
  const runs: any[] = [];
  const w = await startWatcher({ ...TIMING, quiet: true, store, embed: embed.fn, onRun: (r) => runs.push(r) });
  try {
    await waitFor(() => runs.length >= 1, 10000, 'the catch-up run');
    await w.idle();
    assert.equal(runs[0].filesIndexed, 0);
    assert.equal(embed.calls(), 0);
  } finally {
    await w.close();
  }
});

test('catchUp() queues one run under the lock the watcher holds', async () => {
  const file = path.join(root, 'docs', 'f21.md');
  const original = fs.readFileSync(file, 'utf-8');
  const runs: any[] = [];
  const w = await startWatcher({ ...TIMING, catchUpOnStart: false, quiet: true, store, embed: fakeEmbed().fn, onRun: (r) => runs.push(r) });
  try {
    // A change the watcher misses: stop watching the folder, so writing the file fires no event.
    await w.watcher.unwatch(path.join(root, 'docs'));
    fs.writeFileSync(file, doc('file 21', ' Missed by the watcher.'));
    await sleep(TIMING.debounceMs + 500);
    assert.equal(runs.length, 0, 'the change was not seen');
    assert.deepEqual(w.catchUp(), { queued: true, branch: 'main' });
    assert.equal(readLock()?.command, 'codesearch watch', 'the watcher still holds the lock');
    await waitFor(() => runs.length >= 1, 10000, 'the requested run');
    await w.idle();
    assert.equal(runs[0].filesIndexed, 1);
  } finally {
    await w.close();
    fs.writeFileSync(file, original);
    await runIndexer({ store, embed: fakeEmbed().fn, quiet: true });
  }
});
