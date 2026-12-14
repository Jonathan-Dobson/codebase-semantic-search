import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// CONFIG is resolved from process.cwd() at import time, so point cwd at a throwaway
// project BEFORE importing the walker.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'csearch-walker-'));
fs.writeFileSync(path.join(root, '.codesearchrc.json'), JSON.stringify({
  indexDirs: ['README.md', 'docs', 'missing.md'],
}));
fs.writeFileSync(path.join(root, 'README.md'), '# Root readme\n');
fs.writeFileSync(path.join(root, 'NOT-LISTED.md'), '# not listed\n');
fs.mkdirSync(path.join(root, 'docs'));
fs.writeFileSync(path.join(root, 'docs', 'a.md'), '# A\n');
process.chdir(root);
const { walkFiles, getChangedFiles, hashContent } = await import('../src/walker.js');

test('indexDirs may name a single file', async () => {
  const files = (await walkFiles()).map((f) => f.relativePath).sort();
  assert.deepEqual(files, ['README.md', path.join('docs', 'a.md')]);
});

test('a file entry gets the root module and its real language', async () => {
  const readme = (await walkFiles()).find((f) => f.relativePath === 'README.md');
  assert.equal(readme?.module, 'root');
  assert.equal(readme?.language, 'markdown');
});

test('getChangedFiles: same mtime+size skips unread, a new mtime with the same contents is only touched', () => {
  const entry = (rel: string, mtimeMs: number, size: number) =>
    ({ absolutePath: rel, relativePath: rel, language: 'markdown', module: 'root', lastModified: '', mtimeMs, size });
  const text: Record<string, string> = { 'kept.md': 'k', 'touched.md': 't', 'edited.md': 'new' };
  const reads: string[] = [];
  const read = (f: { relativePath: string }) => { reads.push(f.relativePath); return text[f.relativePath]; };
  const state = {
    version: 2 as const, collectionName: 'c', lastIndexedAt: '',
    files: {
      'kept.md': { hash: hashContent('k'), mtimeMs: 1, size: 1 },
      'touched.md': { hash: hashContent('t'), mtimeMs: 1, size: 1 },
      'edited.md': { hash: hashContent('old'), mtimeMs: 1, size: 3 },
      'gone.md': { hash: hashContent('g'), mtimeMs: 1, size: 1 },
    },
  };
  const changes = getChangedFiles([entry('kept.md', 1, 1), entry('touched.md', 2, 1), entry('edited.md', 2, 3)], state, read);
  assert.deepEqual(reads.sort(), ['edited.md', 'touched.md'], 'kept.md matched on mtime+size and was not read');
  assert.deepEqual(changes.toIndex.map((c) => c.file.relativePath), ['edited.md']);
  assert.deepEqual(Object.keys(changes.touched), ['touched.md']);
  assert.deepEqual(changes.toDelete, ['gone.md']);
  assert.equal(changes.hashed, 2);
});
