import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nodeSupported, unsupportedNodeMessage, MIN_NODE_MAJOR } from '../src/node-version.js';
import fs from 'fs';

test('Node 24 and newer are supported; 22 and 20 are not', () => {
  assert.equal(MIN_NODE_MAJOR, 24);
  for (const v of ['v24.0.0', 'v24.18.0', 'v26.1.0', 'v27.0.0']) assert.equal(nodeSupported(v), true, v);
  for (const v of ['v22.22.1', 'v20.20.2', 'v23.11.0', 'garbage']) assert.equal(nodeSupported(v), false, v);
});

test('the refusal names the version and the binary, so a cron job shows which node is wrong', () => {
  const msg = unsupportedNodeMessage('v22.22.1', '/usr/bin/node');
  assert.match(msg, /needs Node\.js 24 or newer, but this is v22\.22\.1 \(\/usr\/bin\/node\)/);
});

test('package.json engines matches MIN_NODE_MAJOR', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf-8'));
  assert.equal(pkg.engines.node, `>=${MIN_NODE_MAJOR}`);
});
