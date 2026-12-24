import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.IMA_BRIDGE_NO_START = '1';
const { checkRagCookieShape, askKnowledgeBase } = await import('../bridge/server.mjs');

const COMPLETE_COOKIE = 'IMA-GUID=guid-1; PLATFORM=H5; IMA-UID=42; IMA-TOKEN=old-token; IMA-REFRESH-TOKEN=rt; UID-TYPE=1; TOKEN-TYPE=2';
const ACCOUNT_ONLY_COOKIE = 'IMA-UID=42; IMA-TOKEN=old-token; IMA-REFRESH-TOKEN=rt; UID-TYPE=1; TOKEN-TYPE=2';

function installFetchMock(qaResponse) {
  const previous = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const href = String(url);
    calls.push({ href, init });
    if (href.endsWith('/cgi-bin/auth_login/refresh')) {
      return new Response(JSON.stringify({ code: 0, token: 'fresh-token', token_valid_time: '7200' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (href.endsWith('/cgi-bin/session_logic/init_session')) {
      return new Response(JSON.stringify({ code: 0, session_id: 'session-1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (href.endsWith('/cgi-bin/assistant/qa')) return qaResponse();
    throw new Error(`unexpected fetch: ${href}`);
  };
  return { calls, restore: () => { globalThis.fetch = previous; } };
}

function withCookie(t, value) {
  const previous = process.env.IMA_COOKIE;
  process.env.IMA_COOKIE = value;
  t.after(() => {
    if (previous === undefined) delete process.env.IMA_COOKIE;
    else process.env.IMA_COOKIE = previous;
  });
}

test('RAG cookie shape requires both account fields and real request-header environment fields', () => {
  assert.deepEqual(checkRagCookieShape(COMPLETE_COOKIE), { ok: true, missing: [] });
  assert.deepEqual(checkRagCookieShape(ACCOUNT_ONLY_COOKIE), {
    ok: false,
    missing: ['请求头环境字段（如 IMA-GUID / PLATFORM）'],
  });
  assert.deepEqual(checkRagCookieShape('IMA-GUID=guid-1; PLATFORM=H5; IMA-UID=42'), {
    ok: false,
    missing: ['IMA-TOKEN'],
  });
  assert.deepEqual(checkRagCookieShape('IMA-UID=42; IMA-TOKEN=old-token; IMA-GUID=<redacted>'), {
    ok: false,
    missing: ['请求头环境字段（如 IMA-GUID / PLATFORM）'],
  });
  assert.equal(checkRagCookieShape('').ok, false);
});

test('ask_knowledge_base explains an incomplete cookie locally without sending a network request', async (t) => {
  withCookie(t, ACCOUNT_ONLY_COOKIE);
  const mock = installFetchMock(() => { throw new Error('must not fetch'); });
  t.after(mock.restore);
  await assert.rejects(
    () => askKnowledgeBase('问题', 'kb-1'),
    /IMA_COOKIE 不完整，缺少：请求头环境字段.*解除全部配置.*从内置浏览器完成授权.*不要只复制本地存储/
  );
  assert.equal(mock.calls.length, 0, 'no refresh or ask request is made with a partial cookie');
});

test('ask_knowledge_base returns a successful SSE answer with a complete login cookie', async (t) => {
  withCookie(t, COMPLETE_COOKIE);
  const sse = [
    'data: {"Type":"blockMessage","Data":{"text_message":{"Text":"知识库里的资料是测试内容。"}}}',
    '',
    'data: [DONE]',
    '',
  ].join('\n');
  const mock = installFetchMock(() => new Response(sse, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  }));
  t.after(mock.restore);
  const result = await askKnowledgeBase('有哪些资料？', 'kb-1');
  assert.equal(result.answer, '知识库里的资料是测试内容。');
  assert.equal(result.sse_event_count, 1);
  const qa = mock.calls.find(call => call.href.endsWith('/cgi-bin/assistant/qa'));
  assert.ok(qa);
  assert.equal(qa.init.headers['x-ima-cookie'], COMPLETE_COOKIE.replace('IMA-TOKEN=old-token', 'IMA-TOKEN=fresh-token'));
});

test('ask_knowledge_base turns an empty SSE stream into an actionable error instead of returning no answer', async (t) => {
  withCookie(t, COMPLETE_COOKIE);
  const mock = installFetchMock(() => new Response('data: {"Type":"heartbeat"}\n\ndata: [DONE]\n\n', {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  }));
  t.after(mock.restore);
  await assert.rejects(
    () => askKnowledgeBase('问题', 'kb-1'),
    /IMA 问答没有返回可用回答（HTTP 200，Content-Type: text\/event-stream; charset=utf-8，SSE 事件数=1）.*登录态失效或不完整.*解除全部配置/
  );
});

test('ask_knowledge_base surfaces an HTTP 200 JSON login failure rather than treating it as an empty answer', async (t) => {
  withCookie(t, COMPLETE_COOKIE);
  const mock = installFetchMock(() => new Response(JSON.stringify({ code: 41, msg: '登录过期' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }));
  t.after(mock.restore);
  await assert.rejects(
    () => askKnowledgeBase('问题', 'kb-1'),
    /IMA 问答失败 \[41\]：登录过期。登录态可能已过期或不完整，请在插件侧栏重新完成授权并保存连接/
  );
});
