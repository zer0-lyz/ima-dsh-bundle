import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../index.js';

test('unsafe beacon import is absent and draft rejects cross-origin requests', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ima-import-'));
  const previous = process.env.IMA_GUIDE_STATE_DIR;
  process.env.IMA_GUIDE_STATE_DIR = dir;
  const routes = new Map();
  const ctx = {
    tools: { register() { return () => {}; } },
    effect(fn) { fn(); },
    get(name) {
      return name === 'connection' ? { fetch: { register(route) { routes.set(route.path, route); return () => {}; } } } : undefined;
    },
  };
  try {
    apply(ctx);
    assert.equal(routes.has('/api/ima-guide/cookie/import'), false);
    const save = routes.get('/api/ima-guide/draft/save');
    const read = routes.get('/api/ima-guide/draft');
    const clear = routes.get('/api/ima-guide/draft/clear');
    const url = 'http://localhost/api/ima-guide/draft/save';
    const body = JSON.stringify({ key: 'sk-test', cookie: 'IMA-TOKEN=t; IMA-UID=u' });
    const cross = await save.fetch(new Request(url, { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body }));
    assert.equal(cross.status, 403);
    assert.equal((await read.fetch(new Request('http://localhost/api/ima-guide/draft', { headers: { 'sec-fetch-site': 'cross-site' } }))).status, 403);
    assert.equal((await save.fetch(new Request(url, { method: 'POST', headers: { 'content-type': 'text/plain' }, body }))).status, 415);
    const result = await (await save.fetch(new Request(url, { method: 'POST', headers: { origin: 'http://localhost', 'content-type': 'application/json' }, body }))).json();
    assert.deepEqual(result, { ok: true }, 'save must not echo credentials');
    const stored = await (await read.fetch(new Request('http://localhost/api/ima-guide/draft'))).json();
    assert.equal(stored.draft.key, 'sk-test');
    const clearUrl = 'http://localhost/api/ima-guide/draft/clear';
    const clearHeaders = { origin: 'http://localhost', 'content-type': 'application/json' };
    assert.equal((await clear.fetch(new Request(clearUrl, { method: 'POST', headers: { ...clearHeaders, origin: 'https://evil.example' }, body: '{}' }))).status, 403);
    assert.equal((await clear.fetch(new Request(clearUrl, { method: 'POST', headers: { ...clearHeaders, 'content-type': 'text/plain' }, body: '{}' }))).status, 415);
    assert.deepEqual(await (await clear.fetch(new Request(clearUrl, { method: 'POST', headers: clearHeaders, body: '{}' }))).json(), { ok: true });
    assert.equal((await (await read.fetch(new Request('http://localhost/api/ima-guide/draft'))).json()).draft, null);
  } finally {
    if (previous === undefined) delete process.env.IMA_GUIDE_STATE_DIR;
    else process.env.IMA_GUIDE_STATE_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
