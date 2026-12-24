import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../index.js';

test('cookie import route stores a beacon body, merges the draft and reports readiness', async () => {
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
    const route = routes.get('/api/ima-guide/cookie/import');
    assert.ok(route, 'the import route is registered');
    const check = async () => (await route.fetch(new Request('http://localhost/api/ima-guide/cookie/import'))).json();
    assert.deepEqual(await check(), { ok: true, ready: false }, 'before any import the cookie is not ready');
    // 先存一份只有 API Key 的草稿，导入不能覆盖它。
    const draftRoute = routes.get('/api/ima-guide/draft/save');
    await draftRoute.fetch(new Request('http://localhost/api/ima-guide/draft/save', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'sk-test' }),
    }));
    const missing = await route.fetch(new Request('http://localhost/api/ima-guide/cookie/import', {
      method: 'POST', body: 'IMA-TOKEN=t1',
    }));
    assert.equal(missing.status, 400, 'a cookie without IMA-UID is rejected');
    const beacon = await route.fetch(new Request('http://localhost/api/ima-guide/cookie/import', {
      method: 'POST', headers: { 'content-type': 'text/plain;charset=UTF-8' },
      body: 'x-ima-cookie: IMA-TOKEN=t1; IMA-UID=u1; IMA-REFRESH-TOKEN=r1',
    })).then(response => response.json());
    assert.equal(beacon.ok, true);
    assert.equal(beacon.ready, true);
    assert.equal(beacon.draft.key, 'sk-test', 'the import merges into the existing draft');
    assert.equal(beacon.draft.cookie, 'IMA-TOKEN=t1; IMA-UID=u1; IMA-REFRESH-TOKEN=r1');
    assert.deepEqual(await check(), { ok: true, ready: true }, 'after the import the cookie is ready');
    const jsonBody = await route.fetch(new Request('http://localhost/api/ima-guide/cookie/import', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cookie: 'IMA-UID=u2; IMA-TOKEN=t2' }),
    })).then(response => response.json());
    assert.equal(jsonBody.ok, true);
    assert.equal(jsonBody.draft.cookie, 'IMA-UID=u2; IMA-TOKEN=t2');
  } finally {
    if (previous === undefined) delete process.env.IMA_GUIDE_STATE_DIR;
    else process.env.IMA_GUIDE_STATE_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
