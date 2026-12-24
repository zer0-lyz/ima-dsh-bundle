import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, chmod, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearDraft, readDraft, saveDraft, sanitizeDraft } from '../draft.js';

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

test('clearDraft deletes the saved draft and is safe to call again', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ima-draft-clear-'));
  const previous = process.env.IMA_GUIDE_STATE_DIR;
  process.env.IMA_GUIDE_STATE_DIR = dir;
  try {
    await saveDraft({ key: 'sk-local', cookie: 'IMA-TOKEN=t; IMA-UID=u' });
    assert.ok(await readDraft());
    await clearDraft();
    assert.equal(await readDraft(), null);
    await clearDraft();
    assert.equal(await readDraft(), null);
  } finally {
    if (previous === undefined) delete process.env.IMA_GUIDE_STATE_DIR;
    else process.env.IMA_GUIDE_STATE_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test('a cleared-draft tombstone written by an older host never resurfaces as a draft', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ima-draft-tombstone-'));
  const previous = process.env.IMA_GUIDE_STATE_DIR;
  process.env.IMA_GUIDE_STATE_DIR = dir;
  try {
    await saveDraft({ path: '__ima_dsh_setup_cleared__' });
    assert.equal(await readDraft(), null);
  } finally {
    if (previous === undefined) delete process.env.IMA_GUIDE_STATE_DIR;
    else process.env.IMA_GUIDE_STATE_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test('new and replaced drafts have private POSIX permissions', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ima-draft-permissions-'));
  const previous = process.env.IMA_GUIDE_STATE_DIR;
  const state = join(dir, 'new-state');
  process.env.IMA_GUIDE_STATE_DIR = state;
  try {
    await saveDraft({ key: 'test-secret' });
    const file = join(state, 'ima-guide-draft.json');
    assert.equal((await stat(state)).mode & 0o777, 0o700);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    await chmod(file, 0o644);
    await writeFile(file, '{"key":"old"}');
    await saveDraft({ key: 'new-secret' });
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await readDraft()).key, 'new-secret');
  } finally {
    if (previous === undefined) delete process.env.IMA_GUIDE_STATE_DIR;
    else process.env.IMA_GUIDE_STATE_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
