import { test } from 'node:test';
import assert from 'node:assert/strict';
import { kindOf, parseKnowledgeBases } from '../knowledge.js';

const entry = (overrides) => ({
  id: '123',
  cookie_knowledge_base_id: 'cookie-1',
  openapi_knowledge_base_id: 'openapi-1',
  type: 1,
  new_type: 1002,
  basic_info: { name: '示例自建知识库', description: '自建', knowledge_total_size: 12, knowledge_base_status_toast: '今天', creator: { nickname: '示例用户' } },
  member_info: { member_count: 1 },
  ...overrides,
});

test('kindOf maps IMA type and new_type', () => {
  assert.equal(kindOf({ type: 1 }), 'own');
  assert.equal(kindOf({ type: 2 }), 'shared');
  assert.equal(kindOf({ type: 3 }), 'subscribed');
  assert.equal(kindOf({ new_type: 1005 }), 'subscribed');
  assert.equal(kindOf({ new_type: 1002 }), 'own');
  assert.equal(kindOf({}), 'other');
});

test('parseKnowledgeBases reads the real list_knowledge_bases_full shape', () => {
  const items = parseKnowledgeBases({ knowledge_bases: [
    entry({}),
    entry({ id: '2', cookie_knowledge_base_id: 'cookie-2', type: 3, new_type: 1005, basic_info: { name: '深证信（巨潮）公告库', knowledge_total_size: 300, creator: { nickname: '深证信' } } }),
    entry({ id: '3', cookie_knowledge_base_id: '', openapi_knowledge_base_id: 'openapi-3', type: 2, basic_info: { name: '资产评估' } }),
    { basic_info: { name: '没有 id 的库' } },
  ] });
  assert.equal(items.length, 3);
  assert.deepEqual(items.map(item => item.kind), ['own', 'subscribed', 'shared']);
  assert.equal(items[0].id, 'cookie-1');
  assert.equal(items[0].askId, 'cookie-1');
  assert.equal(items[0].openapiId, 'openapi-1');
  assert.equal(items[0].docs, 12);
  assert.equal(items[0].updated, '今天');
  assert.equal(items[0].creator, '示例用户');
  assert.equal(items[1].title, '深证信（巨潮）公告库');
  assert.equal(items[2].id, 'openapi-3');
  assert.equal(items[2].askId, null);
  assert.equal(items[2].openapiId, 'openapi-3');
});

test('parseKnowledgeBases falls back to a loose scan for unknown shapes', () => {
  const items = parseKnowledgeBases({ data: { list: [{ name: '某个库', knowledge_base_id: 'kb-9' }] } });
  assert.equal(items.length, 1);
  assert.equal(items[0].title, '某个库');
  assert.equal(items[0].id, 'kb-9');
  assert.equal(items[0].askId, null);
  assert.equal(items[0].kind, 'other');
});

test('only explicit cookie IDs become ask IDs in fallback and known shapes', () => {
  const items = parseKnowledgeBases({ data: { list: [
    { name: 'cookie', cookieKnowledgeBaseId: 'ask-1', openapiKnowledgeBaseId: 'open-1' },
    { name: 'openapi', openapi_knowledge_base_id: 'open-2' },
    { name: 'unknown', id: 'unknown-3' },
  ] } });
  assert.deepEqual(items.map(item => item.askId), ['ask-1', null, null]);
  assert.equal(items[0].openapiId, 'open-1');
  assert.equal(items[1].openapiId, 'open-2');
  const known = parseKnowledgeBases({ knowledge_bases: [entry({ cookie_knowledge_base_id: '', openapi_knowledge_base_id: '', id: 'unknown' })] });
  assert.equal(known[0].askId, null);
});

test('parseKnowledgeBases tolerates empty input', () => {
  assert.deepEqual(parseKnowledgeBases(null), []);
  assert.deepEqual(parseKnowledgeBases({ knowledge_bases: [] }), []);
});
