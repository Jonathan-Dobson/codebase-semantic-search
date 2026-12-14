// Issue #9: one writer per collection. A second indexer is refused while another holds the lock;
// a lock whose holder is gone is removed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { FakeStore, fakeEmbed } from './helpers/fakes.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'csearch-lock-'));
process.env.CODESEARCH_LOCK_DIR = path.join(root, '.locks');
process.env.CODESEARCH_CACHE_DIR = path.join(root, '.cache');
process.env.CODESEARCH_TRACK_DIR = path.join(root, '.tracking');
fs.writeFileSync(path.join(root, '.codesearchrc.json'), JSON.stringify({ indexDirs: ['docs'], collectionName: 'lock_test' }));
fs.mkdirSync(path.join(root, 'docs'));
fs.writeFileSync(path.join(root, 'docs', 'a.md'), '# A\n\nA paragraph long enough to be embedded as a chunk by the markdown chunker here.\n');
process.chdir(root);

const { acquireLock, readLock, LockHeldError } = await import('../src/lock.js');
const { runIndexer } = await import('../src/indexer.js');
const { CONFIG } = await import('../src/config.js');

/** Start a separate process that takes the lock, as `serve:watch` would, and keeps it. */
async function holdInChild(): Promise<ChildProcess> {
  const script = `
    const { acquireLock } = await import(${JSON.stringify(path.join(here, '..', 'src', 'lock.ts'))});
    acquireLock('codesearch serve:watch', process.env.LOCK_FILE);
    console.log('locked');
    setInterval(() => {}, 1000);
  `;
  // Run it in the temp project, so its config names the same collection.
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', script], {
    cwd: root,
    env: { ...process.env, LOCK_FILE: CONFIG.lockFile },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on('data', (d) => String(d).includes('locked') && resolve());
    child.on('exit', (code) => reject(new Error(`lock holder exited early (${code})`)));
  });
  return child;
}

test('the lock file is keyed by Milvus address and collection, outside the project', () => {
  assert.equal(path.basename(CONFIG.lockFile), '127.0.0.1_19530_lock_test.lock');
  assert.ok(CONFIG.lockFile.startsWith(process.env.CODESEARCH_LOCK_DIR!));
});

test('a second indexer is refused while another process holds the lock, and embeds nothing', async () => {
  const child = await holdInChild();
  try {
    assert.throws(() => acquireLock('codesearch index'), (err: any) => {
      assert.ok(err instanceof LockHeldError);
      assert.equal(err.holder.pid, child.pid);
      assert.match(err.message, /Another indexer is already writing to collection "lock_test"/);
      assert.match(err.message, /codesearch serve:watch/);
      return true;
    });
    const embed = fakeEmbed();
    await assert.rejects(runIndexer({ store: new FakeStore(), embed: embed.fn, quiet: true }), LockHeldError);
    assert.equal(embed.calls(), 0);
  } finally {
    child.kill('SIGKILL');
    await new Promise((r) => child.once('exit', r));
  }
});

test('a lock left by a killed process is stale and is taken over', async () => {
  // The child above was killed with SIGKILL: its lock file is still there.
  assert.ok(fs.existsSync(CONFIG.lockFile), 'SIGKILL leaves the lock behind');
  const warn = console.warn;
  console.warn = () => {};
  try {
    const release = acquireLock('codesearch index');
    assert.equal(readLock()?.pid, process.pid);
    release();
    assert.equal(fs.existsSync(CONFIG.lockFile), false, 'released on completion');
  } finally {
    console.warn = warn;
  }
});

test('a lock whose PID now belongs to another process is stale', () => {
  // Our own PID, but a start time that isn't ours: a reused PID.
  fs.mkdirSync(path.dirname(CONFIG.lockFile), { recursive: true });
  fs.writeFileSync(CONFIG.lockFile, JSON.stringify({
    pid: process.pid, procStart: '1', hostname: os.hostname(), startedAt: 'then', command: 'x',
    workspaceRoot: root, collectionName: 'lock_test',
  }));
  if (!fs.existsSync(`/proc/${process.pid}/stat`)) return; // start times are only checked on Linux
  const warn = console.warn;
  console.warn = () => {};
  try {
    acquireLock('codesearch index')();
  } finally {
    console.warn = warn;
  }
});

test('the lock is re-entrant within one process (up: index, then watch)', () => {
  const outer = acquireLock('codesearch up');
  const inner = acquireLock('codesearch index');
  inner();
  assert.equal(readLock()?.pid, process.pid, 'still held by the outer caller');
  outer();
  assert.equal(fs.existsSync(CONFIG.lockFile), false);
});

test('index runs normally once the lock is free', async () => {
  const embed = fakeEmbed();
  await runIndexer({ store: new FakeStore(), embed: embed.fn, quiet: true });
  assert.ok(embed.count() > 0);
  assert.equal(fs.existsSync(CONFIG.lockFile), false);
});
