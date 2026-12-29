import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BRIDGE = fileURLToPath(new URL('../bridge/server.mjs', import.meta.url));

function startBridge() {
  const child = spawn(process.execPath, [BRIDGE], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: '/nonexistent-home-for-ima-bridge-test', USERPROFILE: '/nonexistent-home-for-ima-bridge-test', ...(process.env.SystemRoot ? {SystemRoot:process.env.SystemRoot}: {}) },
  });
  const pending = new Map();
  const stderr = [];
  let buffer = '';
  child.stdout.on('data', chunk => {
    buffer += chunk.toString('utf8');
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { message = { invalidLine: line }; }
      const entry = pending.get(message.id);
      if (entry) { pending.delete(message.id); entry.resolve(message); }
    }
  });
  child.stderr.on('data', chunk => stderr.push(chunk.toString('utf8')));
  const send = (message) => child.stdin.write(JSON.stringify(message) + '\n');
  const request = (id, method, params) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout waiting for ${method}`)); }, 5000);
    pending.set(id, { resolve: message => { clearTimeout(timer); resolve(message); } });
    send({ jsonrpc: '2.0', id, method, params });
  });
  return { child, send, request, stderr };
}

test('bundled bridge speaks MCP over stdio without npm dependencies', async (t) => {
  const bridge = startBridge();
  t.after(() => { bridge.child.kill(); });
  bridge.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

  const init = await bridge.request(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  assert.equal(init.jsonrpc, '2.0');
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.deepEqual(init.result.capabilities, { tools: {} });
  assert.equal(init.result.serverInfo.name, 'ima-mcp-server');

  const list = await bridge.request(2, 'tools/list', {});
  const names = list.result.tools.map(tool => tool.name);
  assert.ok(names.includes('ask_knowledge_base'));
  assert.ok(names.includes('list_knowledge_bases_full'));
  assert.ok(list.result.tools.every(tool => typeof tool.description === 'string' && tool.inputSchema));

  const ping = await bridge.request(3, 'ping', {});
  assert.deepEqual(ping.result, {});

  const missing = await bridge.request(4, 'no/such/method', {});
  assert.equal(missing.error.code, -32601);

  const unknown = await bridge.request(5, 'tools/call', { name: '__no_such_tool__', arguments: {} });
  assert.equal(unknown.result.isError, true);
  assert.match(unknown.result.content[0].text, /未知工具/);
});
