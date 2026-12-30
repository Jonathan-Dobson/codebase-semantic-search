// Branch tracking: the watcher reindexes only for the one branch chosen with `codesearch track`,
// pauses off it, and catches up when HEAD returns. Real chokidar and git; Milvus and Ollama faked.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { FakeStore, fakeEmbed, waitFor } from './helpers/fakes.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'csearch-trackbr-'));
process.env.CODESEARCH_LOCK_DIR = path.join(root, '.state', 'locks');
process.env.CODESEARCH_TRACK_DIR = path.join(root, '.state', 'tracking');
process.env.CODESEARCH_CACHE_DIR = path.join(root, '.state', 'cache');
for (const k of ['EMBEDDING_MODEL', 'EMBEDDING_DOCUMENT_PREFIX', 'CODESEARCH_EMBEDDING_CACHE', 'CODESEARCH_WATCH_BRANCH']) delete process.env[k];
fs.writeFileSync(path.join(root, '.codesearchrc.json'), JSON.stringify({ indexDirs: ['docs'], collectionName: 'trackbr_test' }));
fs.writeFileSync(path.join(root, '.gitignore'), '.state\n.search-index-state*.json\n');
fs.mkdirSync(path.join(root, 'docs'));
const para = (n: string) => `This paragraph about ${n} is long enough to be a chunk of its own in the markdown chunker, which wants over thirty tokens.`;
const doc = (name: string, extra = '') => `# ${name}\n\n${para(name + ' intro')}${extra}\n\n## Usage\n\n${para(name + ' usage')}\n`;
const FILES = 12;
const file = (i: number) => path.join(root, 'docs', `f${String(i).padStart(2, '0')}.md`);
for (let i = 0; i < FILES; i++) fs.writeFileSync(file(i), doc(`file ${i}`));
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: root, stdio: 'pipe' }).toString();
git('init', '-q', '-b', 'main');
git('add', '.');
git('commit', '-qm', 'init');
git('checkout', '-q', '-b', 'other');
for (let i = 0; i < 4; i++) fs.writeFileSync(file(i), doc(`file ${i}`, ' Other branch.'));
git('commit', '-qam', 'other');
git('checkout', '-q', 'main');
process.chdir(root);

const { startWatcher } = await import('../src/watcher.js');
const { runIndexer } = await import('../src/indexer.js');
const { walkFiles } = await import('../src/walker.js');
const { chunkFile } = await import('../src/chunker.js');
const { CONFIG } = await import('../src/config.js');
const { runTrack, readTrack, clearTrack, pauseReason, describeTracking, trackingStats, estimateTrack, TrackError } = await import('../src/track.js');

const log = console.log;
console.log = () => {};
after(() => {
  console.log = log;
});

const TIMING = { debounceMs: 200, gitSettleMs: 800, gitPollMs: 50 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const head = () => git('rev-parse', 'HEAD').trim();
const quietLog = () => {};

async function expectedKeys() {
  return (await walkFiles()).flatMap((f) => chunkFile(f).map((c) => `${c.filePath}:${c.startLine}-${c.endLine}`)).sort();
}

function reset() {
  clearTrack();
  fs.rmSync(CONFIG.stateFile, { force: true });
  fs.rmSync(path.dirname(CONFIG.cacheFile), { recursive: true, force: true });
}

test('the tracked branch is per machine, outside the project and its rc file', () => {
  assert.ok(CONFIG.trackFile.startsWith(path.join(root, '.state', 'tracking')));
  assert.equal(readTrack(), null);
  assert.ok(!('trackedBranch' in JSON.parse(fs.readFileSync(path.join(root, '.codesearchrc.json'), 'utf-8'))));
});

test('track without --yes asks first, and a "no" changes nothing', async () => {
  reset();
  const store = new FakeStore();
  const embed = fakeEmbed();
  const asked: string[] = [];
  const out = await runTrack({
    branch: 'main', store, embed: embed.fn, log: quietLog, quiet: true,
    confirm: async (q) => {
      asked.push(q);
      // Asked before anything happened: nothing tracked, nothing embedded or stored yet.
      assert.equal(readTrack(), null);
      assert.equal(embed.calls(), 0);
      return false;
    },
  });
  assert.deepEqual(asked, ['Track main?']);
  assert.equal(out.status, 'declined');
  assert.equal(readTrack(), null);
  assert.equal(embed.calls(), 0);
  assert.equal(store.rows.size, 0);
  // The estimate it showed: everything to index, nothing cached yet.
  assert.ok(out.estimate);
  assert.equal(out.estimate!.files, FILES);
  assert.equal(out.estimate!.filesToIndex, FILES);
  assert.equal(out.estimate!.cacheHits, 0);
  assert.equal(out.estimate!.embedsNeeded, out.estimate!.chunksToStore);
});

test('track refuses to guess when it cannot ask: no terminal and no --yes', async () => {
  reset();
  const isTTY = process.stdin.isTTY;
  (process.stdin as any).isTTY = false;
  try {
    await assert.rejects(runTrack({ branch: 'main', store: new FakeStore(), log: quietLog, quiet: true }), TrackError);
    assert.equal(readTrack(), null);
  } finally {
    (process.stdin as any).isTTY = isTTY;
  }
  await assert.rejects(runTrack({ branch: 'nope', yes: true, store: new FakeStore(), log: quietLog }), /no local branch "nope"/);
});

test('track --yes indexes the branch and records the commit the collection reflects', async () => {
  reset();
  const store = new FakeStore();
  const embed = fakeEmbed();
  const out = await runTrack({ branch: 'main', yes: true, store, embed: embed.fn, log: quietLog, quiet: true });
  assert.equal(out.status, 'tracked');
  assert.deepEqual(store.keys(), await expectedKeys());
  const t = readTrack()!;
  assert.equal(t.branch, 'main');
  assert.equal(t.indexedCommit, head());
  assert.ok(describeTracking().includes(`main @ ${head().slice(0, 12)}`));
  assert.deepEqual({ ...trackingStats(), indexedAt: null }, { trackedBranch: 'main', indexedCommit: head(), indexedAt: null, trackingPaused: null });

  // The estimate for another branch reads that branch's tree without checking it out.
  const est = await estimateTrack('other', { store });
  assert.equal(est.fromWorkingTree, false);
  assert.equal(est.filesToIndex, 4);
  assert.equal(est.filesToRemove, 0);
  // Each changed file's Usage section is the same on both branches, so it is cached already;
  // only the changed intro sections need the model.
  assert.equal(est.chunksToStore, 8);
  assert.equal(est.cacheHits, 4);
  assert.equal(est.embedsNeeded, 4);
});

test('the estimate does not trust a pre-0.5 ledger for files the collection lacks', async () => {
  reset();
  const store = new FakeStore();
  await runIndexer({ store, embed: fakeEmbed().fn, quiet: true, lockHeld: true });
  const files = await walkFiles();
  await store.deleteFiles(files.slice(2).map((f) => f.relativePath));
  fs.rmSync(CONFIG.stateFile);
  fs.writeFileSync(CONFIG.legacyStateFile, JSON.stringify({ fileHashes: Object.fromEntries(files.map((f) => [f.relativePath, f.lastModified])) }));
  try {
    assert.equal((await estimateTrack('main', { store })).filesToIndex, FILES - 2);
  } finally {
    fs.rmSync(CONFIG.legacyStateFile);
  }
});

test('untracked: file changes are not reindexed', async () => {
  reset();
  const store = new FakeStore();
  await runIndexer({ store, embed: fakeEmbed().fn, quiet: true, lockHeld: true });
  const embed = fakeEmbed();
  const runs: any[] = [];
  const w = await startWatcher({ ...TIMING, catchUpOnStart: false, quiet: true, store, embed: embed.fn, onRun: (r) => runs.push(r) });
  const original = fs.readFileSync(file(7), 'utf-8');
  try {
    fs.writeFileSync(file(7), doc('file 7', ' Edited.'));
    await sleep(TIMING.debounceMs + TIMING.gitSettleMs + 1500);
    await w.idle();
    assert.equal(runs.length, 0, 'no run without a tracked branch');
    assert.equal(embed.calls(), 0);
  } finally {
    fs.writeFileSync(file(7), original);
    await w.close();
  }
});

test('untracked: no catch-up on start, and catchUp() says why', async () => {
  reset();
  const store = new FakeStore();
  await runIndexer({ store, embed: fakeEmbed().fn, quiet: true, lockHeld: true });
  const embed = fakeEmbed();
  const runs: any[] = [];
  const w = await startWatcher({ ...TIMING, quiet: true, store, embed: embed.fn, onRun: (r) => runs.push(r) });
  try {
    await sleep(TIMING.debounceMs + TIMING.gitSettleMs + 1000);
    await w.idle();
    assert.equal(runs.length, 0, 'nothing to catch up without a tracked branch');
    const r = w.catchUp();
    assert.equal(r.queued, false);
    assert.match(r.reason ?? '', /no branch tracked/);
  } finally {
    await w.close();
  }
});

test('tracked: switching off the branch and back makes 0 embed calls and deletes nothing', async () => {
  reset();
  const store = new FakeStore();
  await runTrack({ branch: 'main', yes: true, store, embed: fakeEmbed().fn, log: quietLog, quiet: true });
  const before = store.keys();
  const embed = fakeEmbed();
  const runs: any[] = [];
  const w = await startWatcher({ ...TIMING, catchUpOnStart: false, quiet: true, store, embed: embed.fn, onRun: (r) => runs.push(r) });
  try {
    store.ops = [];
    git('checkout', '-q', 'other');
    await sleep(TIMING.debounceMs + TIMING.gitSettleMs + 1500);
    await w.idle();
    assert.equal(runs.length, 0, 'paused while HEAD is on another branch');
    assert.equal(pauseReason('main'), 'HEAD is on other, not main');
    assert.equal(trackingStats().trackingPaused, 'HEAD is on other, not main');

    git('checkout', '-q', 'main');
    await waitFor(() => runs.length >= 1, 10000, 'the catch-up run');
    await sleep(TIMING.gitSettleMs + 500);
    await w.idle();
    assert.equal(runs.length, 1, 'one catch-up run');
    assert.equal(embed.calls(), 0, 'no embed calls');
    assert.deepEqual(store.ops.filter((o) => o.startsWith('delete')), [], 'no chunks deleted');
    assert.deepEqual(store.keys(), before);
    assert.equal(readTrack()!.indexedCommit, head());
  } finally {
    await w.close();
  }
});

test('paused while HEAD is detached or git is mid-merge; caught up afterwards', async () => {
  reset();
  const store = new FakeStore();
  await runTrack({ branch: 'main', yes: true, store, embed: fakeEmbed().fn, log: quietLog, quiet: true });
  const runs: any[] = [];
  const w = await startWatcher({ ...TIMING, catchUpOnStart: false, quiet: true, store, embed: fakeEmbed().fn, onRun: (r) => runs.push(r) });
  const mergeHead = path.join(root, '.git', 'MERGE_HEAD');
  const original = fs.readFileSync(file(9), 'utf-8');
  try {
    git('checkout', '-q', '--detach');
    assert.equal(pauseReason('main'), 'HEAD is detached, not on main');
    await sleep(TIMING.gitSettleMs + 1000);
    git('checkout', '-q', 'main');
    await waitFor(() => runs.length >= 1, 10000, 'catch-up after detached HEAD');
    await w.idle();
    const afterDetach = runs.length;

    fs.writeFileSync(mergeHead, head() + '\n');
    assert.equal(pauseReason('main'), 'git is in the middle of a merge');
    await sleep(200);
    fs.writeFileSync(file(9), doc('file 9', ' Edited mid-merge.'));
    await sleep(TIMING.debounceMs + TIMING.gitSettleMs + 1500);
    assert.equal(runs.length, afterDetach, 'no run while the merge is unfinished');
    fs.rmSync(mergeHead);
    await waitFor(() => runs.length > afterDetach, 10000, 'catch-up after the merge');
    await w.idle();
    assert.equal(runs.at(-1).filesIndexed, 1);
  } finally {
    fs.rmSync(mergeHead, { force: true });
    fs.writeFileSync(file(9), original);
    await sleep(TIMING.debounceMs + TIMING.gitSettleMs + 500);
    await w.idle();
    await w.close();
  }
});

test('tracking a branch while the watcher runs: it catches up; untrack stops reindexing', async () => {
  reset();
  const store = new FakeStore();
  const embed = fakeEmbed();
  const runs: any[] = [];
  const w = await startWatcher({ ...TIMING, catchUpOnStart: false, quiet: true, store, embed: embed.fn, onRun: (r) => runs.push(r) });
  try {
    // In another process `track` would find the watcher's lock and leave the work to it; the
    // lock is re-entrant within one process, so the test asks track not to index.
    const out = await runTrack({ branch: 'main', yes: true, noIndex: true, store, embed: embed.fn, log: quietLog, quiet: true });
    assert.equal(out.status, 'tracked');
    assert.equal(store.rows.size, 0);
    await waitFor(() => runs.length >= 1, 10000, 'the watcher to build the index');
    await w.idle();
    assert.deepEqual(store.keys(), await expectedKeys());

    clearTrack();
    await sleep(300);
    await w.idle();
    const n = runs.length;
    const original = fs.readFileSync(file(5), 'utf-8');
    fs.writeFileSync(file(5), doc('file 5', ' Edited after untrack.'));
    await sleep(TIMING.debounceMs + TIMING.gitSettleMs + 1500);
    await w.idle();
    assert.equal(runs.length, n, 'untracked: no more runs');
    fs.writeFileSync(file(5), original);
  } finally {
    await w.close();
  }
});
