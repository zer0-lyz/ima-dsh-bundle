import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getImaToolStatus } from '../status.js';
test('reports unknown when registry is absent or fails', () => {
  assert.equal(getImaToolStatus(null).state, 'unknown');
  assert.equal(getImaToolStatus({ get() { throw Error('secret must not escape'); } }).state, 'unknown');
  assert.doesNotMatch(JSON.stringify(getImaToolStatus({ get() { throw Error('secret must not escape'); } })), /secret/);
});
test('distinguishes both visible tools from partial visibility', () => {
  assert.equal(getImaToolStatus({ get: () => ({}) }).state, 'tools-visible');
  const partial = getImaToolStatus({ get: name => name.includes('ask_') ? {} : undefined });
  assert.equal(partial.state, 'tools-missing');
  assert.equal(partial.available.length, 2);
  assert.match(partial.limitation, /does not verify/);
});
test('detects independent namespace without combining partial servers', () => {
  const native = getImaToolStatus({ get: name => name.startsWith('mcp__ima-plugin__') ? {} : undefined });
  assert.equal(native.state, 'tools-visible');
  assert.equal(native.connections.find(connection => connection.server === 'ima-plugin').available.length, 2);
  const mixed = getImaToolStatus({ get: name => name === 'mcp__ima__ask_knowledge_base' || name === 'mcp__ima-plugin__list_knowledge_bases_full' ? {} : undefined });
  assert.equal(mixed.state, 'tools-missing');
});
test('recommends reuse of the ready connection and names it', () => {
  const ready = getImaToolStatus({ get: name => name.startsWith('mcp__ima__') ? {} : undefined });
  assert.equal(ready.ready, 'ima');
  assert.match(ready.recommendation, /mcp__ima__ask_knowledge_base/);
  assert.match(ready.recommendation, /不要在插件页面再新建/);
});
test('recommends the plugin page only when no connection is ready', () => {
  const none = getImaToolStatus({ get: () => undefined });
  assert.equal(none.ready, null);
  assert.match(none.recommendation, /插件 → IMA 连接/);
  assert.match(none.recommendation, /连接器市场/);
  const unknown = getImaToolStatus(null);
  assert.match(unknown.recommendation, /工具注册表不可用/);
});
