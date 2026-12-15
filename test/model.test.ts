import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultPrefixes,
  scoreBandsFor,
  compareSettings,
  legacySettings,
  settingsToProperties,
  settingsToDescription,
  settingsFromCollection,
  ModelMismatchError,
  type ModelSettings,
} from '../src/model.js';

const nomic: ModelSettings = { embeddingModel: 'nomic-embed-text', documentPrefix: 'search_document: ', queryPrefix: 'search_query: ', embeddingDimensions: 768 };
const gemma: ModelSettings = { embeddingModel: 'embeddinggemma', documentPrefix: 'title: none | text: ', queryPrefix: 'task: code retrieval | query: ', embeddingDimensions: 768 };

test('default prefixes by model, whatever the tag', () => {
  assert.deepEqual(defaultPrefixes('nomic-embed-text'), { documentPrefix: 'search_document: ', queryPrefix: 'search_query: ' });
  assert.deepEqual(defaultPrefixes('nomic-embed-text:latest'), { documentPrefix: 'search_document: ', queryPrefix: 'search_query: ' });
  assert.deepEqual(defaultPrefixes('embeddinggemma'), { documentPrefix: 'title: none | text: ', queryPrefix: 'task: code retrieval | query: ' });
  assert.deepEqual(defaultPrefixes('embeddinggemma:300m'), defaultPrefixes('embeddinggemma'));
  assert.deepEqual(defaultPrefixes('mxbai-embed-large'), { documentPrefix: '', queryPrefix: '' });
});

test('a collection with no record is nomic with the old prefixes', () => {
  assert.equal(settingsFromCollection([], ''), null);
  assert.equal(settingsFromCollection(undefined, 'some other description'), null);
  assert.deepEqual(legacySettings(768), nomic);
});

test('settings round-trip through collection properties, and through the description as a fallback', () => {
  const props = Object.entries(settingsToProperties(gemma)).map(([key, value]) => ({ key, value }));
  assert.deepEqual(settingsFromCollection(props, ''), gemma);
  assert.deepEqual(settingsFromCollection([], settingsToDescription(gemma)), gemma);
});

test('compareSettings: model, either prefix and dimensions all count; :latest is the same model', () => {
  assert.deepEqual(compareSettings(nomic, nomic), []);
  assert.deepEqual(compareSettings(nomic, { ...nomic, embeddingModel: 'nomic-embed-text:latest' }), []);
  assert.equal(compareSettings(nomic, gemma).length, 3);
  assert.equal(compareSettings(gemma, { ...gemma, queryPrefix: '' }).length, 1);
  assert.equal(compareSettings(gemma, { ...gemma, embeddingDimensions: 1024 }).length, 1);
  assert.equal(compareSettings(gemma, { ...gemma, embeddingModel: 'embeddinggemma:300m' }).length, 1, 'only :latest is implied');
});

test('the mismatch error names the differences and the ways out', () => {
  const err = new ModelMismatchError('uv_chunks', nomic, gemma, true);
  assert.match(err.message, /Collection "uv_chunks" was built with different embedding settings/);
  assert.match(err.message, /model: collection "nomic-embed-text", config "embeddinggemma"/);
  assert.match(err.message, /before 0\.5\.0/);
  assert.match(err.message, /codesearch index --full/);
});

test('score bands are per model, whatever the tag; others get nomic\'s', () => {
  assert.deepEqual(scoreBandsFor('nomic-embed-text'), { strong: 0.75, check: 0.55 });
  assert.deepEqual(scoreBandsFor('embeddinggemma:latest'), { strong: 0.65, check: 0.5 });
  assert.deepEqual(scoreBandsFor('mxbai-embed-large'), { strong: 0.75, check: 0.55 });
});

test('a valid scoreBands override wins; an invalid one is ignored', () => {
  assert.deepEqual(scoreBandsFor('embeddinggemma', { strong: 0.7, check: 0.45 }), { strong: 0.7, check: 0.45 });
  assert.deepEqual(scoreBandsFor('embeddinggemma', { strong: 0.4, check: 0.6 }), { strong: 0.65, check: 0.5 });
  assert.deepEqual(scoreBandsFor('embeddinggemma', { strong: '0.7' }), { strong: 0.65, check: 0.5 });
});
