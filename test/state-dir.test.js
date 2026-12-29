import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { stateDir } from '../state-dir.js';
import { getSelection, setSelection } from '../selection.js';
import { readDraft, saveDraft, clearDraft } from '../draft.js';

test('state root follows DSH_HOME, with explicit override and default compatibility', () => {
  const home = path.join(os.tmpdir(), 'mock-home');
  assert.equal(stateDir({}, home), path.join(home, '.dsh'));
  assert.equal(stateDir({ DSH_HOME: '  ' }, home), path.join(home, '.dsh'));
  assert.equal(stateDir({ DSH_HOME: '~/isolated' }, home), path.join(home, 'isolated'));
  assert.equal(stateDir({ DSH_HOME: 'relative-home' }, home), path.resolve('relative-home'));
  assert.equal(stateDir({ DSH_HOME: '/ignored', IMA_GUIDE_STATE_DIR: '~/override' }, home), path.join(home, 'override'));
});

test('same session ID remains isolated across DSH homes; clear affects only its own home', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'ima-home-isolation-'));
  const oldHome = process.env.DSH_HOME;
  const oldOverride = process.env.IMA_GUIDE_STATE_DIR;
  const a = path.join(base, 'a'), b = path.join(base, 'b');
  const session = 'same-synthetic-session';
  delete process.env.IMA_GUIDE_STATE_DIR;
  try {
    process.env.DSH_HOME = a;
    await setSelection(session, [{ id: 'library-a', title: 'A' }]);
    await saveDraft({ path: 'synthetic-a-only' });
    process.env.DSH_HOME = b;
    assert.deepEqual((await getSelection(session)).selections, []);
    assert.equal(await readDraft(), null);
    await setSelection(session, [{ id: 'library-b', title: 'B' }]);
    await saveDraft({ path: 'synthetic-b-only' });
    assert.equal((await getSelection(session)).selection.id, 'library-b');
    assert.equal((await readDraft()).path, 'synthetic-b-only');
    await setSelection(session, []);
    await clearDraft();
    assert.deepEqual((await getSelection(session)).selections, []);
    assert.equal(await readDraft(), null);
    process.env.DSH_HOME = a;
    assert.equal((await getSelection(session)).selection.id, 'library-a');
    assert.equal((await readDraft()).path, 'synthetic-a-only');
    if (process.platform !== 'win32') {
      for (const file of ['ima-guide-selection.json', 'ima-guide-draft.json']) {
        assert.equal((await stat(path.join(a, file))).mode & 0o777, 0o600);
      }
    }
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome;
    if (oldOverride === undefined) delete process.env.IMA_GUIDE_STATE_DIR; else process.env.IMA_GUIDE_STATE_DIR = oldOverride;
    await rm(base, { recursive: true, force: true });
  }
});
