import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  effectiveScope,
  ScopeError,
  buildOnlyExpr,
  docsPathsOf,
  finishSection,
  parseScope,
  parseStatusFilter,
} from '../src/search-run.js';
import { renderSearchMarkdown } from '../src/render-search.js';
import type { FileStatus } from '../src/status.js';

test('scope: request wins, then ignore means legacy, then the project default, then legacy', () => {
  assert.deepEqual(effectiveScope('docs', undefined, 'both'), { scope: 'docs', source: 'request' });
  assert.deepEqual(effectiveScope(undefined, [], 'both'), {});
  assert.deepEqual(effectiveScope(undefined, undefined, 'both'), { scope: 'both', source: 'config' });
  assert.deepEqual(effectiveScope(undefined, undefined, ''), {});
  assert.deepEqual(effectiveScope(undefined, undefined, 'bogus'), {});
});

test('scope and ignore together are refused', () => {
  assert.throws(() => effectiveScope('code', ['docs/'], ''), ScopeError);
});

test('parsers refuse unknown values', () => {
  assert.equal(parseScope('all').ok, false);
  assert.deepEqual(parseScope(undefined), { ok: true });
  assert.equal(parseStatusFilter('old').ok, false);
  assert.deepEqual(parseStatusFilter(undefined), { ok: true, status: 'any' });
});

test('docs paths fall back to searchIgnore', () => {
  assert.deepEqual(docsPathsOf({ docsPaths: [], searchIgnore: ['docs/', 'CONTEXT.md'] }), ['docs/', 'CONTEXT.md']);
  assert.deepEqual(docsPathsOf({ docsPaths: ['wiki/'], searchIgnore: ['docs/'] }), ['wiki/']);
});

test('the docs filter matches any docs path', () => {
  assert.equal(
    buildOnlyExpr(['docs/', 'CONTEXT.md']),
    'file_path like "docs/%" or (file_path == "CONTEXT.md" or file_path like "CONTEXT.md/%")',
  );
  assert.equal(buildOnlyExpr([]), undefined);
});

const hit = (filePath: string, score: number) => ({
  filePath, score, symbolName: '', chunkType: 'section', startLine: 1, endLine: 2, content: 'x', module: '', language: 'markdown',
});
const statuses: Record<string, FileStatus> = {
  'docs/archive/old.md': { status: 'archived', supersededBy: 'docs/new.md' },
};
const statusOf = (p: string): FileStatus => statuses[p] ?? { status: 'current' };

test('an outdated hit ranks below a slightly weaker current one, but stays', () => {
  const s = finishSection('docs', [hit('docs/archive/old.md', 0.80), hit('docs/new.md', 0.76)], { status: 'any', penalty: 0.9, limit: 10 }, statusOf);
  assert.deepEqual(s.hits.map((h) => h.filePath), ['docs/new.md', 'docs/archive/old.md']);
  assert.equal(s.hits[1].score, 0.80);
  assert.ok(Math.abs(s.hits[1].rankScore - 0.72) < 1e-9);
});

test('the score filter uses the raw score, so the penalty never hides a hit', () => {
  const s = finishSection('docs', [hit('docs/new.md', 0.80), hit('docs/archive/old.md', 0.71)], { status: 'any', penalty: 0.5, limit: 10 }, statusOf);
  assert.equal(s.hits.length, 2);
});

test('status: current leaves outdated hits out; limit caps the section', () => {
  const raw = [hit('docs/archive/old.md', 0.8), hit('docs/a.md', 0.79), hit('docs/b.md', 0.78)];
  const s = finishSection('docs', raw, { status: 'current', penalty: 0.9, limit: 1 }, statusOf);
  assert.deepEqual(s.hits.map((h) => h.filePath), ['docs/a.md']);
});

test('markdown: section headings and the label above an outdated hit', () => {
  const md = renderSearchMarkdown({
    query: 'q', count: 2, topK: 5, clipStoreSize: 2, scope: 'scope: both (project default)',
    hits: [
      { id: 1, filePath: 'src/a.ts', symbolName: 'a', score: 0.8, startLine: 1, endLine: 2, content: 'code', language: 'typescript', section: 'code' },
      { id: 2, filePath: 'docs/archive/old.md', symbolName: null, score: 0.8, rankScore: 0.72, startLine: 1, endLine: 2, content: 'doc', language: 'markdown', section: 'docs', label: '[ARCHIVED, superseded by docs/new.md]' },
    ],
  });
  assert.match(md, /scope: both \(project default\)/);
  assert.match(md, /## Code \(1\)[\s\S]*## Docs \(1\)/);
  assert.match(md, /---\n\n\[ARCHIVED, superseded by docs\/new\.md\]\n\n```markdown/);
  assert.match(md, /score: 0\.8 • rank score: 0\.72/);
});
