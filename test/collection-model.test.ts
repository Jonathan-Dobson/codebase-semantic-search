// index, serve, mcp and search all go through ensureCollection / verifyCollectionModel.
// The Milvus client is mocked: no server needed.
import { test, beforeEach, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'csearch-colmodel-'));
fs.writeFileSync(path.join(root, '.codesearchrc.json'), JSON.stringify({ embeddingModel: 'embeddinggemma', collectionName: 'gemma_chunks' }));
process.chdir(root);
for (const k of ['EMBEDDING_MODEL', 'EMBEDDING_DOCUMENT_PREFIX', 'EMBEDDING_QUERY_PREFIX', 'EMBEDDING_DIMENSIONS']) delete process.env[k];
const milvusMod = await import('../src/milvus.js');
const { ensureCollection, verifyCollectionModel, getRecordedModel, getMilvusClient, dropCollection } = milvusMod;
const { settingsToProperties, ModelMismatchError } = await import('../src/model.js');
const { CONFIG, configuredModel } = await import('../src/config.js');

const client: any = getMilvusClient();
let described: any;
let created: any;
const props = (s: Record<string, string>) => Object.entries(s).map(([key, value]) => ({ key, value }));
const dimField = (dim: number) => ({ name: 'embedding', type_params: [{ key: 'dim', value: String(dim) }] });

beforeEach(async (c) => {
  const t = c as TestContext;
  created = null;
  t.mock.method(client, 'hasCollection', async () => ({ value: described !== null }));
  t.mock.method(client, 'describeCollection', async () => described);
  t.mock.method(client, 'createCollection', async (req: any) => { created = req; });
  t.mock.method(client, 'createIndex', async () => ({}));
  t.mock.method(client, 'loadCollection', async () => ({}));
  t.mock.method(client, 'dropCollection', async () => ({}));
  t.mock.method(console, 'log', () => {});
  await dropCollection(); // clears the per-process verified cache
});

test('a new collection records model, prefixes and dimensions', async () => {
  described = null;
  await ensureCollection();
  assert.deepEqual(created.properties, settingsToProperties(configuredModel()));
  assert.deepEqual(JSON.parse(created.description).codesearch, configuredModel());
});

test('a collection built with the same settings passes', async () => {
  described = { properties: props(settingsToProperties(configuredModel())), schema: { description: '', fields: [dimField(768)] } };
  await ensureCollection();
  assert.equal((await verifyCollectionModel()).source, 'collection');
});

test('a collection from before 0.5.0 is taken as nomic and refused under embeddinggemma', async () => {
  described = { properties: [], schema: { description: '', fields: [dimField(768)] } };
  const recorded = await getRecordedModel();
  assert.equal(recorded.source, 'assumed');
  assert.equal(recorded.settings.embeddingModel, 'nomic-embed-text');
  await assert.rejects(ensureCollection(), (err: any) => {
    assert.ok(err instanceof ModelMismatchError);
    assert.match(err.message, /Collection "gemma_chunks"/);
    assert.match(err.message, /before 0\.5\.0/);
    return true;
  });
});

test('different prefixes on the same model are refused too', async () => {
  described = { properties: props(settingsToProperties({ ...configuredModel(), queryPrefix: '' })), schema: { fields: [dimField(768)] } };
  await assert.rejects(verifyCollectionModel(), /queryPrefix: collection "", config "task: code retrieval \| query: "/);
});

test('search refuses before embedding the query', async (t) => {
  described = { properties: [], schema: { fields: [dimField(768)] } };
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => { throw new Error('should not be called'); });
  const { runSearch } = await import('../src/search-run.js');
  await assert.rejects(runSearch({ query: 'auth' } as any), ModelMismatchError);
  assert.equal(fetchMock.mock.callCount(), 0);
  assert.equal(CONFIG.collectionName, 'gemma_chunks');
});
