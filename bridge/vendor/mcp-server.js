// Minimal MCP JSON-RPC server: initialize/ping + registered tool handlers.
// Only the slice used by server.mjs is implemented, without the SDK/zod stacks.
const LATEST_PROTOCOL_VERSION = '2025-11-25';
const SUPPORTED_PROTOCOL_VERSIONS = [LATEST_PROTOCOL_VERSION, '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07'];

export class Server {
  constructor(serverInfo, options = {}) {
    this.serverInfo = serverInfo;
    this.capabilities = options.capabilities || {};
    this.handlers = new Map();
    this.pending = new Map();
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
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') return;
    if (message.method === 'notifications/cancelled') {
      const pending=this.pending.get(message.params?.requestId);
      pending?.abort(new Error('MCP request cancelled'));
      return;
    }
    const hasId = message.id !== undefined && message.id !== null;
    if (!hasId) return;
    const {id,method,params}=message;
    if (this.pending.has(id)) return;
    if (this.pending.size>=32 && method==='tools/call') {
      void this.transport.send({jsonrpc:'2.0',id,error:{code:-32000,message:'IMA busy; retry after other requests finish'}}).catch(()=>{});
      return;
    }
    const controller=new AbortController();
    this.pending.set(id,controller);
    void this._dispatch(method,params||{},controller.signal).then(
      result => { if (!controller.signal.aborted) return this.transport.send({jsonrpc:'2.0',id,result}); },
      error => { if (!controller.signal.aborted) return this.transport.send({jsonrpc:'2.0',id,error:{code:error?.code||-32603,message:error?.message||String(error)}}); },
    ).catch(()=>{console.error('[mcp] failed to reply');}).finally(()=>this.pending.delete(id));
  }

  async _dispatch(method, params, signal) {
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
    return handler({ method, params }, { signal });
  }
}
