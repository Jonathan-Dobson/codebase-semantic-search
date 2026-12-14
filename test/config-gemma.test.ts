// CONFIG is resolved per process from cwd: point it at a project that picks embeddinggemma.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'csearch-gemma-'));
fs.writeFileSync(path.join(root, '.codesearchrc.json'), JSON.stringify({ embeddingModel: 'embeddinggemma', queryPrefix: '' }));
process.chdir(root);
delete process.env.EMBEDDING_MODEL;
delete process.env.EMBEDDING_DOCUMENT_PREFIX;
delete process.env.EMBEDDING_QUERY_PREFIX;
const { CONFIG, configuredModel } = await import('../src/config.js');

test('embeddinggemma gets its own document prefix by default', () => {
  assert.equal(CONFIG.documentPrefix, 'title: none | text: ');
});

test('an empty prefix in the rc file means no prefix, not the default', () => {
  assert.equal(CONFIG.queryPrefix, '');
  assert.deepEqual(configuredModel(), { embeddingModel: 'embeddinggemma', documentPrefix: 'title: none | text: ', queryPrefix: '', embeddingDimensions: 768 });
});
