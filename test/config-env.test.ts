// Env vars override the rc file and the model defaults.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'csearch-env-'));
fs.writeFileSync(path.join(root, '.codesearchrc.json'), JSON.stringify({ embeddingModel: 'nomic-embed-text', documentPrefix: 'rc: ' }));
process.chdir(root);
process.env.EMBEDDING_MODEL = 'embeddinggemma';
process.env.EMBEDDING_DOCUMENT_PREFIX = 'env doc: ';
delete process.env.EMBEDDING_QUERY_PREFIX;
const { CONFIG } = await import('../src/config.js');

test('EMBEDDING_MODEL picks the defaults; EMBEDDING_DOCUMENT_PREFIX beats the rc file', () => {
  assert.equal(CONFIG.embeddingModel, 'embeddinggemma');
  assert.equal(CONFIG.documentPrefix, 'env doc: ');
  assert.equal(CONFIG.queryPrefix, 'task: code retrieval | query: ');
});

test('the default model keeps the old nomic prefixes', async () => {
  const { defaultPrefixes } = await import('../src/model.js');
  assert.deepEqual(defaultPrefixes('nomic-embed-text'), { documentPrefix: 'search_document: ', queryPrefix: 'search_query: ' });
});
