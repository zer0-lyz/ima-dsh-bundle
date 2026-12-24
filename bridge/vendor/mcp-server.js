// Minimal MCP JSON-RPC server: initialize/ping + registered tool handlers.
// Only the slice used by server.mjs is implemented, without the SDK/zod stacks.
const LATEST_PROTOCOL_VERSION = '2025-11-25';
const SUPPORTED_PROTOCOL_VERSIONS = [LATEST_PROTOCOL_VERSION, '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07'];

export class Server {
  constructor(serverInfo, options = {}) {
    this.serverInfo = serverInfo;
    this.capabilities = options.capabilities || {};
    this.handlers = new Map();
    this.transport = undefined;
  }

  setRequestHandler(schema, handler) {
    this.handlers.set(schema.method, handler);
  }

  async connect(transport) {
    this.transport = transport;
    transport.onmessage = (message) => { this._onMessage(message); };
    transport.onerror = (error) => { console.error('[mcp] transport error:', error && error.message ? error.message : error); };
    await transport.start();
  }

  _onMessage(message) {
    if (!message || typeof message !== 'object') return;
    const hasId = message.id !== undefined && message.id !== null;
    if (!hasId) return; // notifications (initialized, cancelled, ...) need no reply
    const { id, method, params } = message;
    void this._dispatch(method, params || {}).then(
      result => this.transport.send({ jsonrpc: '2.0', id, result }),
      error => this.transport.send({ jsonrpc: '2.0', id, error: { code: error && error.code || -32603, message: (error && error.message) || String(error) } }),
    ).catch(error => {
      console.error('[mcp] failed to reply:', error && error.message ? error.message : error);
    });
  }

  async _dispatch(method, params) {
    if (method === 'initialize') {
      const requested = params.protocolVersion;
      return {
        protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION,
        capabilities: this.capabilities,
        serverInfo: this.serverInfo,
      };
    }
    if (method === 'ping') return {};
    const handler = this.handlers.get(method);
    if (!handler) {
      const error = new Error(`Method not found: ${method}`);
      error.code = -32601;
      throw error;
    }
    return handler({ method, params }, { signal: undefined });
  }
}
