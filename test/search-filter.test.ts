import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSearchFilter } from '../src/milvus.js';

test('no filters, no expression and no values', () => {
  assert.deepEqual(buildSearchFilter(undefined), { filter: undefined, exprValues: undefined });
  assert.deepEqual(buildSearchFilter({}), { filter: undefined, exprValues: undefined });
});

test('module, language and chunk type are placeholders; their values never enter the expression', () => {
  const evil = 'x" || module != "';
  const { filter, exprValues } = buildSearchFilter({ module: evil, language: 'typescript', chunkType: 'function' });
  assert.equal(filter, 'module == {module} && language == {language} && chunk_type == {chunk_type}');
  assert.deepEqual(exprValues, { module: evil, language: 'typescript', chunk_type: 'function' });
  assert.ok(!filter!.includes(evil));
});

test('ignore and only parts are still appended as expressions', () => {
  const { filter, exprValues } = buildSearchFilter({ language: 'markdown', ignore: ['docs/'], only: 'file_path like "a%"' });
  assert.equal(filter, 'language == {language} && (not (file_path like "docs/%")) && (file_path like "a%")');
  assert.deepEqual(exprValues, { language: 'markdown' });
});
