import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { chunkFile } from '../src/chunker.js';
import type { Chunk } from '../src/chunker.js';
import type { FileEntry } from '../src/walker.js';

// chunkFile() is driven directly with hand-built FileEntry objects; the package root has no
// .codesearchrc.json, so the defaults (maxChunkTokens 800, overlap 5) apply.

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'csearch-chunker-ts-'));

function chunkTs(name: string, source: string, language = 'typescript'): Chunk[] {
  const absolutePath = path.join(root, name);
  fs.writeFileSync(absolutePath, source);
  const st = fs.statSync(absolutePath);
  const file: FileEntry = {
    absolutePath,
    relativePath: path.join('src', name),
    language,
    module: 'src',
    lastModified: st.mtime.toISOString(),
    mtimeMs: Math.floor(st.mtimeMs),
    size: st.size,
  };
  return chunkFile(file);
}

function lineOf(source: string, needle: string): number {
  const idx = source.split('\n').findIndex((l) => l.trim() === needle);
  assert.notEqual(idx, -1, `fixture is missing a line equal to ${JSON.stringify(needle)}`);
  return idx + 1;
}

/** A chunk's text must be exactly the file's lines startLine..endLine (ignoring trailing space). */
function assertTextMatchesRange(source: string, chunks: Chunk[]) {
  const lines = source.split('\n');
  for (const c of chunks) {
    const slice = lines.slice(c.startLine - 1, c.endLine).join('\n').trimEnd();
    assert.equal(c.content.trimEnd(), slice, `${c.symbolName} ${c.startLine}-${c.endLine}: text does not match its line range`);
  }
}

const byName = (chunks: Chunk[], name: string) => {
  const c = chunks.find((x) => x.symbolName === name);
  assert.ok(c, `no chunk for ${name}`);
  return c;
};

const HEADER = [
  "import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';",
  "import { join, resolve, dirname, basename, relative } from 'path';",
  "import { createHash, randomUUID } from 'crypto';",
  "import { EventEmitter } from 'events';",
].join('\n');

const SOURCE = `${HEADER}

// ---- arithmetic helpers ----

/**
 * Adds two numbers.
 *
 * Used by the totals.
 */
export function add(a: number, b: number): number {
  return a + b;
}

// Subtracts b from a.
// Never negative in practice.
export const sub = (a: number, b: number): number => a - b;

const y = 1; // a trailing note about y
export function bare(): number {
  return y;
}

/* A file-level note, not about the next function. */

export function afterGap(): number {
  return 2;
}
`;

test('every TypeScript chunk\'s text is exactly the lines of its range', () => {
  assertTextMatchesRange(SOURCE, chunkTs('ranges.ts', SOURCE));
});

test('a doc comment belongs to its declaration, and the range starts at the comment', () => {
  const chunks = chunkTs('doc.ts', SOURCE);
  const add = byName(chunks, 'add');
  assert.equal(add.startLine, lineOf(SOURCE, '/**'));
  assert.equal(add.endLine, lineOf(SOURCE, 'return a + b;') + 1);
  assert.match(add.content, /^\/\*\*\n \* Adds two numbers\./);
  const sub = byName(chunks, 'sub');
  assert.equal(sub.startLine, lineOf(SOURCE, '// Subtracts b from a.'));
  assert.match(sub.content, /Never negative in practice\.\nexport const sub/);
});

test('a comment separated from the declaration by a blank line is not attached to it', () => {
  const chunks = chunkTs('gap.ts', SOURCE);
  assert.doesNotMatch(byName(chunks, 'add').content, /arithmetic helpers/);
  const afterGap = byName(chunks, 'afterGap');
  assert.equal(afterGap.startLine, lineOf(SOURCE, 'export function afterGap(): number {'));
  assert.doesNotMatch(afterGap.content, /file-level note/);
});

test('a trailing comment on the line before is not taken as a leading comment', () => {
  const bare = byName(chunkTs('trailing.ts', SOURCE), 'bare');
  assert.equal(bare.startLine, lineOf(SOURCE, 'export function bare(): number {'));
  assert.doesNotMatch(bare.content, /trailing note/);
});

test('the file header stops before the first declaration\'s comment (no text stored twice)', () => {
  const chunks = chunkTs('header.ts', SOURCE);
  const header = byName(chunks, 'file-header');
  const add = byName(chunks, 'add');
  assert.equal(header.startLine, 1);
  assert.ok(header.endLine < add.startLine, `header ${header.startLine}-${header.endLine} overlaps add at ${add.startLine}`);
  assert.doesNotMatch(header.content, /Adds two numbers/);
});

test('a declaration split into pieces gets the right range for every piece', () => {
  const doc = ['/**', ...Array.from({ length: 15 }, (_, i) => ` * Doc line ${i + 1} explaining the big function in detail.`), ' */'];
  const body = Array.from({ length: 220 }, (_, i) => `  total += compute(${i}, 'some argument text to make the line longer');`);
  const source = [HEADER, '', ...doc, 'export function big(): number {', '  let total = 0;', ...body, '  return total;', '}', ''].join('\n');
  const pieces = chunkTs('big.ts', source).filter((c) => c.symbolName === 'big');
  assert.ok(pieces.length > 1, 'fixture should be split');
  assert.equal(pieces[0].startLine, lineOf(source, '/**'));
  assert.equal(pieces[pieces.length - 1].endLine, source.split('\n').length - 1);
  assertTextMatchesRange(source, pieces);
});

test('a file that starts with a byte-order mark gets the same ranges', () => {
  const source = '﻿' + SOURCE;
  const chunks = chunkTs('bom.ts', source);
  const lines = source.split('\n');
  for (const c of chunks.filter((x) => x.symbolName !== 'file-header')) {
    assert.equal(c.content, lines.slice(c.startLine - 1, c.endLine).join('\n').trimEnd(), `${c.symbolName} ${c.startLine}-${c.endLine}`);
  }
  assert.equal(byName(chunks, 'add').startLine, lineOf(SOURCE, '/**'));
});

test('a comment after the declaration on its last line stays with it', () => {
  const source = `${HEADER}

/** Where a value comes from. */
export type Source =
  | 'saved'    // saved in settings
  | 'fixed';   // a constant in code

export const LIMIT = 10; // per page
`;
  const chunks = chunkTs('trailing-own.ts', source);
  assertTextMatchesRange(source, chunks);
  assert.match(byName(chunks, 'Source').content, /'fixed';   \/\/ a constant in code$/);
  assert.match(byName(chunks, 'LIMIT').content, /\/\/ per page$/);
});

test('a .tsx file is parsed as TSX, so JSX doesn\'t cut a component short', () => {
  const source = `${HEADER}

/** The page. */
export default function Page() {
  return (
    <Suspense fallback={<div className="spin"><Loader /></div>}>
      <Content />
    </Suspense>
  );
}

function Content() {
  return <p>hello</p>;
}
`;
  const chunks = chunkTs('page.tsx', source, 'tsx');
  const page = byName(chunks, 'Page');
  assert.equal(page.startLine, lineOf(source, '/** The page. */'));
  assert.equal(page.endLine, lineOf(source, 'function Content() {') - 2);
  assertTextMatchesRange(source, chunks);
});
