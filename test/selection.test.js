import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getSelection, sanitizeSelection, sanitizeSelectionList, setSelection } from '../selection.js';

async function withStateDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ima-guide-'));
  const previous = process.env.IMA_GUIDE_STATE_DIR;
  process.env.IMA_GUIDE_STATE_DIR = dir;
  try { return await fn(dir); } finally {
    if (previous === undefined) delete process.env.IMA_GUIDE_STATE_DIR;
    else process.env.IMA_GUIDE_STATE_DIR = previous;
  }
}

test('sanitizeSelection keeps ids and drops junk', () => {
  assert.equal(sanitizeSelection(null), null);
  assert.equal(sanitizeSelection({ knowledgeBaseId: '  ' }), null);
  const clean = sanitizeSelection({ knowledgeBaseId: 'kb-1', title: '库', kind: 'nope', docs: 'x', askId: '' });
  assert.equal(clean.id, 'kb-1');
  assert.equal(clean.askId, null);
  assert.equal(clean.askIdVerified, false);
  assert.equal(clean.kind, 'other');
  assert.equal(clean.docs, null);
});

test('sanitizeSelectionList keeps several entries, dedupes by id and drops junk', () => {
  assert.deepEqual(sanitizeSelectionList(null), []);
  assert.deepEqual(sanitizeSelectionList({ knowledgeBaseId: '  ' }), []);
  const list = sanitizeSelectionList([
    { knowledgeBaseId: 'kb-1', title: '一' },
    { knowledgeBaseId: 'kb-1', title: '重复' },
    { knowledgeBaseId: '  ' },
    { knowledgeBaseId: 'kb-2', title: '二' },
  ]);
  assert.deepEqual(list.map(entry => entry.id), ['kb-1', 'kb-2']);
  assert.equal(list[0].title, '一', 'the first entry wins');
  // 单条对象和 { selections: [...] } 两种写法都认。
  assert.deepEqual(sanitizeSelectionList({ knowledgeBaseId: 'kb-3' }).map(entry => entry.id), ['kb-3']);
  assert.deepEqual(sanitizeSelectionList({ selections: [{ knowledgeBaseId: 'kb-4' }] }).map(entry => entry.id), ['kb-4']);
});

test('selection is stored per conversation without falling back to the last one', async () => {
  await withStateDir(async dir => {
    assert.deepEqual(await getSelection('thread-a'), { selections: [], selection: null, threadId: 'thread-a', source: 'none' });

    await setSelection('thread-a', { knowledgeBaseId: 'kb-a', title: 'A 库', kind: 'own', docs: 3 });
    const own = await getSelection('thread-a');
    assert.equal(own.source, 'thread');
    assert.equal(own.threadId, 'thread-a');
    assert.equal(own.selections.length, 1);
    assert.equal(own.selection.id, 'kb-a');

    // 另一个对话还没选过：不能继承任何选择。
    const other = await getSelection('thread-b');
    assert.equal(other.source, 'none');
    assert.equal(other.selection, null);
    assert.equal(other.threadId, 'thread-b');

    await setSelection('thread-b', { knowledgeBaseId: 'kb-b', title: 'B 库', kind: 'subscribed' });
    assert.equal((await getSelection('thread-b')).selection.id, 'kb-b');
    assert.equal((await getSelection('thread-a')).selection.id, 'kb-a');

    const saved = JSON.parse(await readFile(path.join(dir, 'ima-guide-selection.json'), 'utf8'));
    assert.equal(saved.version, 2);
    assert.equal(saved.last.selections[0].id, 'kb-b');
  });
});

test('several knowledge bases can be ticked for one conversation', async () => {
  await withStateDir(async () => {
    const saved = await setSelection('thread-a', [
      { knowledgeBaseId: 'kb-a', title: 'A 库', kind: 'own' },
      { knowledgeBaseId: 'kb-b', title: 'B 库', kind: 'subscribed' },
    ]);
    assert.equal(saved.selections.length, 2);
    assert.equal(saved.selection.id, 'kb-a', 'selection 仍然指向第一个，方便老代码继续用');
    const again = await getSelection('thread-a');
    assert.deepEqual(again.selections.map(entry => entry.id), ['kb-a', 'kb-b']);
    // 另一个对话不能继承所选库。
    const other = await getSelection('thread-b');
    assert.equal(other.source, 'none');
    assert.deepEqual(other.selections, []);
  });
});

test('missing identity and corrupt state fail closed', async () => {
  await withStateDir(async dir => {
    await assert.rejects(getSelection(''), /identity is required/);
    await assert.rejects(setSelection('', [{ id: 'a' }]), /identity is required/);
    await writeFile(path.join(dir, 'ima-guide-selection.json'), '{bad', 'utf8');
    await assert.rejects(getSelection('thread-a'));
    await assert.rejects(setSelection('thread-a', [{ id: 'a' }]));
  });
});

test('malformed stored state and oversized selection fail closed without overwriting', async () => {
  await withStateDir(async dir => {
    const file = path.join(dir, 'ima-guide-selection.json');
    for (const state of [{ byThread: [] }, { byThread: { a: { selections: [{ title: 'invalid' }] } } }]) {
      const original = JSON.stringify(state);
      await writeFile(file, original, 'utf8');
      await assert.rejects(getSelection('a'), /Invalid selection state/);
      await assert.rejects(setSelection('a', [{ id: 'valid' }]), /Invalid selection state/);
      assert.equal(await readFile(file, 'utf8'), original);
    }
    await writeFile(file, JSON.stringify({ byThread: {} }), 'utf8');
    await assert.rejects(setSelection('a', Array.from({ length: 201 }, (_, i) => ({ id: `kb-${i}` }))), /Too many selected/);
    assert.equal((await getSelection('a')).source, 'none');
  });
});

test('concurrent writes preserve separate conversations', async () => {
  await withStateDir(async () => {
    await Promise.all([
      setSelection('thread-a', [{ id: 'a' }]),
      setSelection('thread-b', [{ id: 'b' }]),
    ]);
    assert.equal((await getSelection('thread-a')).selection.id, 'a');
    assert.equal((await getSelection('thread-b')).selection.id, 'b');
  });
});

test('an old single-selection file still reads back as one entry', async () => {
  await withStateDir(async dir => {
    const legacy = {
      version: 1,
      last: { knowledgeBaseId: 'kb-old', title: '旧库', threadId: 'thread-z', selectedAt: '2026-01-01T00:00:00.000Z' },
      byThread: { 'thread-z': { knowledgeBaseId: 'kb-old', title: '旧库', threadId: 'thread-z', selectedAt: '2026-01-01T00:00:00.000Z' } },
    };
    await writeFile(path.join(dir, 'ima-guide-selection.json'), JSON.stringify(legacy), 'utf8');
    const found = await getSelection('thread-z');
    assert.equal(found.source, 'thread');
    assert.equal(found.selections.length, 1);
    assert.equal(found.selections[0].id, 'kb-old');
    assert.equal(found.selections[0].title, '旧库');
    assert.equal(found.selections[0].askId, null);
  });
});

test('unverified legacy ask IDs are not trusted and newly confirmed explicit IDs persist', async () => {
  await withStateDir(async dir => {
    await writeFile(path.join(dir, 'ima-guide-selection.json'), JSON.stringify({ byThread: {
      a: { selections: [{ id: 'old', askId: 'old' }], threadId: 'a' },
    } }), 'utf8');
    assert.equal((await getSelection('a')).selection.askId, null);
    assert.equal((await getSelection('a')).selection.unverifiedAskId, 'old');
    await setSelection('b', [{ id: 'b' }]);
    assert.equal((await getSelection('a')).selection.unverifiedAskId, 'old', 'unrelated writes preserve the legacy identifier');
    await setSelection('a', [{ id: 'new', askId: 'cookie-id' }, { id: 'missing' }]);
    const found = await getSelection('a');
    assert.equal(found.selections[0].askId, 'cookie-id');
    assert.equal(found.selections[1].askId, null);
  });
});

test('an empty selection clears that conversation only', async () => {
  await withStateDir(async () => {
    await setSelection('thread-a', { knowledgeBaseId: 'kb-a', title: 'A 库' });
    await setSelection('thread-b', { knowledgeBaseId: 'kb-b', title: 'B 库' });
    const cleared = await setSelection('thread-b', { knowledgeBaseId: '' });
    assert.equal(cleared.selection, null);
    assert.deepEqual(cleared.selections, []);
    assert.equal((await getSelection('thread-b')).selection, null);
    assert.equal((await getSelection('thread-a')).selection.id, 'kb-a');
    // 最近一次选择就是被清掉的那个，所以全局也没有了。
    assert.equal((await getSelection('thread-c')).selection, null);
    // 空数组同样算清空。
    const emptied = await setSelection('thread-a', []);
    assert.deepEqual(emptied.selections, []);
    assert.equal((await getSelection('thread-a')).selection, null);
  });
});
