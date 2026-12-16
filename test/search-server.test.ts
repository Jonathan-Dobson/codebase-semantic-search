import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import type { AddressInfo } from 'net';

// CONFIG is resolved from process.cwd() at import time, so point cwd at a throwaway
// project BEFORE importing the server. Nothing here touches Milvus or Ollama.
// SEARCH_HOST is cleared so the default bind address is what's tested.
delete process.env.SEARCH_HOST;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'csearch-search-server-'));
fs.writeFileSync(path.join(root, '.codesearchrc.json'), '{}');
fs.writeFileSync(path.join(root, 'hello.txt'), 'one\ntwo\nthree\n');
process.chdir(root);
const { createApp, listen } = await import('../src/search-server.js');
const { CONFIG } = await import('../src/config.js');

const server = await listen(createApp(), 0);
const port = (server.address() as AddressInfo).port;
after(() => { server.closeAllConnections(); server.close(); });

/** A raw request, so the test controls the Host header (fetch won't let it be set). */
function request(opts: { method?: string; path: string; host?: string; origin?: string; body?: unknown }):
  Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method: opts.method ?? 'GET', path: opts.path,
      headers: {
        host: opts.host ?? `127.0.0.1:${port}`,
        ...(opts.origin ? { origin: opts.origin } : {}),
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
      },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('the HTTP server binds to 127.0.0.1 by default', () => {
  assert.equal(CONFIG.searchHost, '127.0.0.1');
  assert.equal((server.address() as AddressInfo).address, '127.0.0.1');
});

test('GET / returns the search page, with a content security policy', async () => {
  const res = await request({ path: '/' });
  assert.equal(res.status, 200);
  assert.match(String(res.headers['content-type']), /^text\/html/);
  assert.match(res.body, /<title>Codebase Search<\/title>/);
  assert.match(String(res.headers['content-security-policy']), /default-src 'none'/);
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
});

test('the page loads nothing from another origin', async () => {
  const res = await request({ path: '/' });
  assert.doesNotMatch(res.body, /(src|href)="(https?:)?\/\//);
  assert.doesNotMatch(res.body, /innerHTML/);
});

test('static files: listed ones are served, anything else is 404', async () => {
  const icon = await request({ path: '/static/favicon.svg' });
  assert.equal(icon.status, 200);
  assert.match(String(icon.headers['content-type']), /^image\/svg\+xml/);
  assert.equal((await request({ path: '/static/..%2Fpackage.json' })).status, 404);
  assert.equal((await request({ path: '/static/index.html' })).status, 404);
});

test('localhost and [::1] Host headers are accepted', async () => {
  assert.equal((await request({ path: '/health', host: `localhost:${port}` })).status, 200);
  assert.equal((await request({ path: '/health', host: `[::1]:${port}` })).status, 200);
});

test('a request addressed to any other host name is refused', async () => {
  for (const host of [`evil.example:${port}`, 'evil.example', `127.0.0.1.evil.example:${port}`]) {
    for (const p of ['/', '/health', '/stats']) {
      const res = await request({ path: p, host });
      assert.equal(res.status, 403, `${host} ${p}`);
    }
  }
  const read = await request({ method: 'POST', path: '/read', host: 'evil.example', body: { filePath: 'hello.txt', startLine: 1, endLine: 3 } });
  assert.equal(read.status, 403);
  assert.doesNotMatch(read.body, /two/);
});

test('a POST from a page on another origin is refused; same-origin and no-origin are not', async () => {
  const body = { filePath: 'hello.txt', startLine: 2, endLine: 3 };
  const cross = await request({ method: 'POST', path: '/read', origin: 'https://evil.example', body });
  assert.equal(cross.status, 403);
  const same = await request({ method: 'POST', path: '/read', origin: `http://127.0.0.1:${port}`, body });
  assert.equal(same.status, 200);
  assert.equal(JSON.parse(same.body).data.content, 'two\nthree');
  const curl = await request({ method: 'POST', path: '/read', body });
  assert.equal(curl.status, 200);
});

test('the page labels hits with the bands /stats gives, not fixed numbers', async () => {
  const res = await request({ path: '/' });
  assert.match(res.body, /BANDS = s\.scoreBands/);
  assert.match(res.body, /score >= BANDS\.strong/);
  assert.match(res.body, /loadStats\(\)\.then\(route\)/);
});

test('POST /search with no body is a 400, not a crash (Express 5 leaves req.body undefined)', async () => {
  const res = await request({ method: 'POST', path: '/search' });
  assert.equal(res.status, 400);
  assert.match(res.body, /query is required/);
});

test('listen rejects when the port is taken instead of reporting success', async () => {
  await assert.rejects(listen(createApp(), port), /EADDRINUSE/);
});

test('POST /catch-up: 409 without a watcher; 202 when the watcher queues a run; 409 with its reason when not', async () => {
  const none = await request({ method: 'POST', path: '/catch-up' });
  assert.equal(none.status, 409);
  assert.match(JSON.parse(none.body).error, /no file watcher runs in this process/);

  let answer: { queued: boolean; reason?: string; branch?: string } = { queued: true, branch: 'DEV' };
  let calls = 0;
  const hooked = await listen(createApp({ catchUp: () => { calls++; return answer; } }), 0);
  const url = `http://127.0.0.1:${(hooked.address() as AddressInfo).port}/catch-up`;
  try {
    const ok = await fetch(url, { method: 'POST' });
    assert.equal(ok.status, 202);
    assert.deepEqual(await ok.json(), { success: true, data: { queued: true, branch: 'DEV' } });

    answer = { queued: false, reason: 'paused: HEAD is on master, not DEV', branch: 'DEV' };
    const paused = await fetch(url, { method: 'POST' });
    assert.equal(paused.status, 409);
    assert.equal((await paused.json()).error, 'paused: HEAD is on master, not DEV');

    const cross = await fetch(url, { method: 'POST', headers: { origin: 'https://evil.example' } });
    assert.equal(cross.status, 403, 'a page on another site cannot trigger it');
    assert.equal(calls, 2);
  } finally {
    hooked.closeAllConnections();
    hooked.close();
  }
});
