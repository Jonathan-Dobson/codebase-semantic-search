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

// ---- detail: hybrid, full, brief -------------------------------------------

import { fenceFor, fullHitIndexes, FULL_PER_SECTION, MAX_FULL_LINES } from '../src/render-search.js';
import { parseDetail } from '../src/search-run.js';
import { unknownFieldsError } from '../src/search-params.js';

const bands = { strong: 0.65, check: 0.5 };
const md = (id: number, score: number, extra: Record<string, unknown> = {}) => ({
  id, filePath: `src/f${id}.ts`, symbolName: `s${id}`, score, startLine: 1, endLine: 2,
  content: `body ${id}`, language: 'typescript', ...extra,
});

test('hybrid: first 3 per section in full, then strong ones; outdated and noise never', () => {
  const hits = [
    md(1, 0.7, { section: 'code' }), md(2, 0.6, { section: 'code' }), md(3, 0.59, { section: 'code' }),
    md(4, 0.58, { section: 'code' }), md(5, 0.66, { section: 'code' }),
    md(6, 0.62, { section: 'docs', label: '[ARCHIVED]' }), md(7, 0.48, { section: 'docs' }), md(8, 0.55, { section: 'docs' }),
  ];
  assert.equal(FULL_PER_SECTION, 3);
  assert.deepEqual([...fullHitIndexes(hits, bands)].sort(), [0, 1, 2, 4, 7]);
});

test('hybrid markdown: full hits first, the rest as one line with id, noise marked', () => {
  const out = renderSearchMarkdown({
    query: 'q', count: 5, topK: 5, clipStoreSize: 5, detail: 'hybrid', bands,
    hits: [md(1, 0.7), md(2, 0.62, { label: '[ARCHIVED]' }), md(3, 0.6), md(4, 0.58), md(5, 0.45)],
  });
  assert.match(out, /detail: hybrid \(3 in full\)/);
  assert.match(out, /```typescript\nbody 1\n```/);
  assert.doesNotMatch(out, /body 2|body 5/);
  assert.match(out, /2 more, one line each \(codebase_clip <id> for the text\):\n\n- \[ARCHIVED\] src\/f2\.ts:1-2 • s2 • score: 0\.62 • id: 2\n- src\/f5\.ts:1-2 • s5 • score: 0\.45 \(noise\) • id: 5/);
  // Full hits come before the list even when a one-liner outranks them.
  assert.ok(out.indexOf('body 4') < out.indexOf('- [ARCHIVED]'));
});

test('hybrid cuts a long chunk and says how to get the rest; full does not', () => {
  const long = Array.from({ length: MAX_FULL_LINES + 5 }, (_, i) => `line ${i + 1}`).join('\n');
  const args = { query: 'q', count: 1, topK: 1, clipStoreSize: 1, bands, hits: [md(9, 0.7, { content: long })] };
  const hybrid = renderSearchMarkdown({ ...args, detail: 'hybrid' });
  assert.match(hybrid, new RegExp(`line ${MAX_FULL_LINES}\\n\`\`\``));
  assert.doesNotMatch(hybrid, new RegExp(`line ${MAX_FULL_LINES + 1}\\b`));
  assert.match(hybrid, /… 5 more lines: codebase_clip 9 for the whole chunk/);
  const full = renderSearchMarkdown({ ...args, detail: 'full' });
  assert.match(full, new RegExp(`line ${MAX_FULL_LINES + 5}\\n\`\`\``));
});

test('brief: every hit one line, no code', () => {
  const out = renderSearchMarkdown({
    query: 'q', count: 2, topK: 2, clipStoreSize: 2, detail: 'brief', bands,
    hits: [md(1, 0.9, { section: 'code' }), md(2, 0.7, { section: 'docs' })],
  });
  assert.match(out, /detail: brief/);
  assert.doesNotMatch(out, /```/);
  assert.match(out, /## Code \(1\)\n\n---\n\nOne line each \(codebase_clip <id> for the text\):\n\n- src\/f1\.ts:1-2 • s1 • score: 0\.9 • id: 1/);
  assert.match(out, /## Docs \(1\)[\s\S]*- src\/f2\.ts/);
});

test('a chunk with its own code fence gets a longer one', () => {
  assert.equal(fenceFor('plain'), '```');
  assert.equal(fenceFor('a\n```json\n{}\n```'), '````');
  const out = renderSearchMarkdown({
    query: 'q', count: 1, topK: 1, clipStoreSize: 1, detail: 'full',
    hits: [md(1, 0.7, { language: 'markdown', content: '### H\n```json\n{}\n```' })],
  });
  assert.match(out, /````markdown\n### H\n```json\n\{\}\n```\n````/);
});

test('detail is validated and accepted by POST /search', () => {
  assert.deepEqual(parseDetail(undefined), { ok: true, detail: 'hybrid' });
  assert.deepEqual(parseDetail('brief'), { ok: true, detail: 'brief' });
  assert.equal(parseDetail('terse').ok, false);
  assert.equal(unknownFieldsError({ query: 'q', detail: 'brief' }), undefined);
});
