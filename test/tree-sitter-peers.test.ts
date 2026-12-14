// Issue #21: the tree-sitter grammars must accept the tree-sitter we install. When they disagreed
// (tree-sitter-c 0.23.3+ wants tree-sitter ^0.22, tree-sitter-cpp and this package want ^0.21),
// `npm install codebase-semantic-search` from the registry never finished: npm swapped the two
// tree-sitter versions forever. The repo's own lockfile hid it, so this checks the installed copies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

function manifest(name: string): { version: string; peerDependencies?: Record<string, string> } {
  return JSON.parse(fs.readFileSync(require.resolve(path.join(name, 'package.json')), 'utf8'));
}

/** Whether `version` satisfies `range`, for the forms these packages use: `X.Y.Z` and `^X.Y.Z`. */
function satisfies(version: string, range: string): boolean {
  const v = version.split('.').map(Number);
  const caret = range.startsWith('^');
  const r = range.replace(/^\^/, '').split('.').map(Number);
  if (!caret) return v.join('.') === r.join('.');
  const cmp = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  if (cmp(v, r) < 0) return false;
  // ^0.Y.Z allows only 0.Y.*; ^X.Y.Z (X > 0) allows X.*.*
  return r[0] === 0 ? v[0] === 0 && v[1] === r[1] : v[0] === r[0];
}

test('satisfies: caret ranges on 0.x versions', () => {
  assert.equal(satisfies('0.21.1', '^0.21.1'), true);
  assert.equal(satisfies('0.21.9', '^0.21.0'), true);
  assert.equal(satisfies('0.22.4', '^0.21.1'), false);
  assert.equal(satisfies('0.21.1', '^0.22.1'), false);
  assert.equal(satisfies('0.23.2', '0.23.2'), true);
});

test('every installed tree-sitter grammar accepts the installed tree-sitter', () => {
  const treeSitter = manifest('tree-sitter').version;
  for (const grammar of ['tree-sitter-c', 'tree-sitter-cpp']) {
    const want = manifest(grammar).peerDependencies?.['tree-sitter'];
    if (!want) continue;
    assert.ok(
      satisfies(treeSitter, want),
      `${grammar}@${manifest(grammar).version} wants tree-sitter ${want}, but ${treeSitter} is installed: `
        + 'npm install of the published package would loop (issue #21). Move the grammars and tree-sitter together.',
    );
  }
});
