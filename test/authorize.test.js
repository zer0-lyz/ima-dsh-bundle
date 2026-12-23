import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { LOGIN_URL, assembleCookie, extractCookie, manualSnippet, opencliCandidates } from '../authorize.js';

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

test('the manual console snippet hooks the header, reads the login state and copies the result', () => {
  const snippet = manualSnippet();
  assert.ok(snippet.includes('x-ima-cookie'), 'it captures the request header');
  assert.ok(snippet.includes('ima-universal-local-storage-accountInfo'), 'it reads the login state from local storage');
  assert.ok(snippet.includes('IMA-TOKEN=') && snippet.includes('IMA-UID='), 'it assembles what the server needs');
  assert.ok(snippet.includes('copy(parts)'), 'it copies the cookie for the user');
  assert.equal(LOGIN_URL, 'https://ima.qq.com/');
});
