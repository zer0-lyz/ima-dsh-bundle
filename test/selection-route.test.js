import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../index.js';

test('selection route returns successful saved multi-selection and supports clearing', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ima-route-'));
  const previous = process.env.IMA_GUIDE_STATE_DIR;
  process.env.IMA_GUIDE_STATE_DIR = dir;
  const routes = new Map();
  const tools = new Map();
  const ctx = {
    tools: { register(tool) { tools.set(tool.name, tool); return () => {}; }, get(name){return name.startsWith('mcp__ima__')?{name}:undefined;}, async execute(){return {results:[{result:{content:[{type:'text',text:JSON.stringify({knowledge_bases:[{id:'a',basic_info:{name:'A'}},{id:'b',basic_info:{name:'B'}}]})}]}}]};} },
    effect(fn) { fn(); },
    get(name) {
      return name === 'connection' ? { fetch: { register(route) { routes.set(route.path, route); return () => {}; } } } : undefined;
    },
  };
  try {
    apply(ctx);
    const route = routes.get('/api/ima-guide/selection/set');
    assert.ok(route);
    const post = selections => route.fetch(new Request('http://localhost/api/ima-guide/selection/set', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ threadId: 'thread-a', selections }),
    }));
    const saved = await (await post([{ knowledgeBaseId: 'a' }, { knowledgeBaseId: 'b' }])).json();
    assert.equal(saved.ok, true);
    assert.deepEqual(saved.selections.map(item => item.id), ['a', 'b']);
    const read = await routes.get('/api/ima-guide/selection').fetch(new Request('http://localhost/api/ima-guide/selection?threadId=thread-a'));
    assert.deepEqual((await read.json()).selections.map(item => item.id), ['a', 'b']);
    const selected = tools.get('ima_selected_knowledge_base');
    const toolResult = await selected.execute({}, { agent: { id: 'thread-a' } });
    assert.deepEqual(toolResult.selections.map(item => item.id), ['a', 'b']);
    assert.match(toolResult.note, /Do not guess/);
    assert.deepEqual((await selected.execute({ threadId: 'thread-a' }, { agent: { id: 'thread-b' } })).selections, []);
    await assert.rejects(selected.execute({}, {}), /calling conversation/);
    const missing = await routes.get('/api/ima-guide/selection').fetch(new Request('http://localhost/api/ima-guide/selection'));
    assert.equal(missing.status, 400);
    const missingPost = await route.fetch(new Request('http://localhost/api/ima-guide/selection/set', { method: 'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ selections: [{ id: 'x' }] }) }));
    assert.equal(missingPost.status, 400);
    for (const invalid of [{ threadId: 'thread-a' }, { threadId: 'thread-a', selections: 'bad' }, { threadId: 'thread-a', selections: [{ title: 'missing id' }] }, { threadId: 'thread-a', selection: [] }]) {
      const response = await route.fetch(new Request('http://localhost/api/ima-guide/selection/set', { method: 'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(invalid) }));
      assert.equal(response.status, 400);
      assert.deepEqual((await selected.execute({}, { agent: { id: 'thread-a' } })).selections.map(item => item.id), ['a', 'b'], 'invalid writes do not clear the existing scope');
    }
    const cleared = await (await post([])).json();
    assert.equal(cleared.ok, true);
    assert.deepEqual(cleared.selections, []);
  } finally {
    if (previous === undefined) delete process.env.IMA_GUIDE_STATE_DIR;
    else process.env.IMA_GUIDE_STATE_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
