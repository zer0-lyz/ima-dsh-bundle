import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readDraft, saveDraft, sanitizeDraft } from '../draft.js';

test('sanitizeDraft keeps only known fields and drops an empty draft', () => {
  assert.deepEqual(sanitizeDraft({ key: 'sk-1', path: '/tmp/s.mjs', client: 'c1', cookie: 'IMA-TOKEN=t', extra: 'junk' }), {
    key: 'sk-1', path: '/tmp/s.mjs', client: 'c1', cookie: 'IMA-TOKEN=t', savedAt: '',
  });
  assert.equal(sanitizeDraft({}), null);
  assert.equal(sanitizeDraft(null), null);
  assert.equal(sanitizeDraft('nope'), null);
});

test('draft save and read round-trip through the state file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ima-draft-test-'));
  const previous = process.env.IMA_GUIDE_STATE_DIR;
  process.env.IMA_GUIDE_STATE_DIR = dir;
  try {
    assert.equal(await readDraft(), null);
    const saved = await saveDraft({ key: 'sk-round', cookie: 'IMA-TOKEN=t; IMA-UID=u' });
    assert.equal(saved.key, 'sk-round');
    assert.match(saved.savedAt, /^\d{4}-\d{2}-\d{2}T/);
    const read = await readDraft();
    assert.equal(read.key, 'sk-round');
    assert.equal(read.cookie, 'IMA-TOKEN=t; IMA-UID=u');
    // 再存一次覆盖旧值；全空草稿应被拒绝
    await saveDraft({ key: 'sk-next' });
    assert.equal((await readDraft()).key, 'sk-next');
    await assert.rejects(() => saveDraft({}));
  } finally {
    if (previous === undefined) delete process.env.IMA_GUIDE_STATE_DIR;
    else process.env.IMA_GUIDE_STATE_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
