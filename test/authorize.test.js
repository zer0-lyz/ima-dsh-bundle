import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { BUNDLED_SERVER_PATH, LOGIN_URL, assembleCookie, detectServerPath, extractCookie, manualSnippet, opencliCandidates } from '../authorize.js';
import { existsSync } from 'node:fs';

test('the plugin ships an IMA bridge and prefers it over local copies', async () => {
  const saved = process.env.IMA_SERVER_PATH;
  delete process.env.IMA_SERVER_PATH;
  try {
    assert.ok(existsSync(BUNDLED_SERVER_PATH));
    assert.equal(await detectServerPath('/nonexistent-home-for-test'), BUNDLED_SERVER_PATH);
  } finally {
    if (saved !== undefined) process.env.IMA_SERVER_PATH = saved;
  }
});

test('reads the cookie from a JSON shaped request preview', () => {
  const text = JSON.stringify({ entries: [{ url: 'https://ima.qq.com/cgi-bin/assistant/qa', headers: { 'x-ima-cookie': 'IMA-BKN=abc123; IMA-TOKEN=xyz' } }] });
  assert.equal(extractCookie(text), 'IMA-BKN=abc123; IMA-TOKEN=xyz');
});

test('reads the cookie from a raw header line', () => {
  assert.equal(extractCookie('x-ima-cookie: IMA-BKN=deadbeef; uid=42\n'), 'IMA-BKN=deadbeef; uid=42');
});

test('returns an empty string when the header is absent', () => {
  assert.equal(extractCookie('{"entries":[]}'), '');
  assert.equal(extractCookie(''), '');
  assert.equal(extractCookie(null), '');
});

test('ignores short values that cannot be a session cookie', () => {
  assert.equal(extractCookie('x-ima-cookie: short'), '');
});

test('opencli candidates start with the user install path', () => {
  const candidates = opencliCandidates('/Users/tester');
  assert.equal(candidates[0], path.join('/Users/tester', '.local', 'bin', 'opencli'));
  assert.ok(candidates.includes('opencli'));
  assert.ok(candidates.every(Boolean));
  assert.ok(opencliCandidates(os.homedir()).length >= 3);
});

test('assembles the page cookie with the login fields the server needs', () => {
  const cookie = assembleCookie({
    cookie: 'IMA-GUID=guid-1; PLATFORM=H5',
    uid: '0123456789abcdef',
    token: 'tok-1',
    refreshToken: 'ref/resh+1',
    idType: '1',
    tokenType: '14',
  });
  assert.equal(cookie, 'IMA-GUID=guid-1; PLATFORM=H5; IMA-UID=0123456789abcdef; IMA-TOKEN=tok-1; IMA-REFRESH-TOKEN=ref%2Fresh%2B1; UID-TYPE=1; TOKEN-TYPE=14');
  assert.ok(cookie.includes('IMA-TOKEN=tok-1'));
  assert.ok(cookie.includes('IMA-UID=0123456789abcdef'));
});

test('assembling without login fields keeps the page cookie untouched', () => {
  assert.equal(assembleCookie({ cookie: 'IMA-GUID=guid-1' }), 'IMA-GUID=guid-1');
  assert.equal(assembleCookie({}), '');
  assert.equal(assembleCookie(null), '');
});

test('the manual console snippet waits for both header environment fields and fresh local login fields', () => {
  const snippet = manualSnippet();
  assert.ok(snippet.includes('x-ima-cookie'), 'it captures the request header');
  assert.ok(snippet.includes('ima-universal-local-storage-accountInfo'), 'it reads the login state from local storage');
  assert.ok(snippet.includes('IMA-UID=') && snippet.includes('IMA-TOKEN='), 'it assembles what the server needs');
  assert.ok(!snippet.includes("source: 'localStorage'") && !snippet.includes("source:'localStorage'"), 'account-only localStorage must never be accepted as a full cookie');
  assert.ok(snippet.includes('envParts') && snippet.includes('accountReady'), 'it requires both environment and account fields');

  let tick = null;
  let cleared = false;
  let copied = '';
  const logs = [];
  const store = new Map([
    ['ima-universal-local-storage-accountInfo', JSON.stringify({ uid: 'old-uid', token: 'old-token', refreshToken: 'old-refresh', idType: '1', tokenType: '2' })],
  ]);
  const trigger = { textContent: '知识库', clicks: 0, click() { this.clicks += 1; } };
  class FakeXHR { setRequestHeader(key, value) { this.headers = { ...(this.headers || {}), [key]: value }; } }
  const window = { fetch: async () => ({}) };
  const context = {
    window,
    XMLHttpRequest: FakeXHR,
    fetch: async () => ({}),
    localStorage: { getItem: key => (store.has(key) ? store.get(key) : null) },
    document: { querySelectorAll: () => [trigger] },
    console: { log: (...args) => logs.push(args), error: (...args) => logs.push(args) },
    copy: value => { copied = value; },
    encodeURIComponent,
    setInterval: (fn) => { tick = fn; return 1; },
    clearInterval: () => { cleared = true; },
  };
  const result = vm.runInNewContext(snippet, context);
  assert.equal(result, 'waiting');
  assert.equal(trigger.clicks, 1, 'it triggers one page request to obtain the header');
  assert.ok(tick, 'the snippet polls for the request header and login state');
  tick();
  assert.equal(copied, '', 'account-only local storage is not enough to emit a cookie');
  FakeXHR.prototype.setRequestHeader.call({}, 'x-ima-cookie', 'IMA-GUID=guid-1; PLATFORM=H5; IMA-UID=9; IMA-TOKEN=stale; IMA-REFRESH-TOKEN=stale');
  store.set('ima-universal-local-storage-accountInfo', JSON.stringify({ uid: '42', token: 'fresh-token', refreshToken: 'ref/resh+1', idType: '1', tokenType: '2' }));
  tick();
  assert.equal(cleared, true);
  assert.equal(copied, 'IMA-GUID=guid-1; PLATFORM=H5; IMA-UID=42; IMA-TOKEN=fresh-token; IMA-REFRESH-TOKEN=ref%2Fresh%2B1; UID-TYPE=1; TOKEN-TYPE=2');
  assert.ok(logs.some(args => String(args[0]).includes('IMA_COOKIE')));
  assert.ok(!copied.includes('old-token') && !copied.includes('stale'), 'request-header login fields do not override fresh account fields');
  assert.equal(LOGIN_URL, 'https://ima.qq.com/');
});
