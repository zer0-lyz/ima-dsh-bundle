// Minimal newline-delimited JSON stdio transport, mirroring the behavior of
// StdioServerTransport from @modelcontextprotocol/sdk (MIT) so the bundled
// bridge runs without the SDK's dependency tree.
export class StdioServerTransport {
  constructor(stdin = process.stdin, stdout = process.stdout) {
    this._stdin = stdin;
    this._stdout = stdout;
    this._buffer = null;
    this._started = false;
    this.onmessage = undefined;
    this.onerror = undefined;
    this.onclose = undefined;
    this._ondata = (chunk) => {
      this._buffer = this._buffer ? Buffer.concat([this._buffer, chunk]) : chunk;
      this._processBuffer();
    };
    this._onerror = (error) => { this.onerror && this.onerror(error); };
  }

  _processBuffer() {
    while (this._buffer) {
      const index = this._buffer.indexOf('\n');
      if (index === -1) {
        if (this._buffer.length > 2*1024*1024) { this._buffer=null; this.onerror?.(new Error("MCP input exceeds size limit")); }
        return;
      }
      if (index > 2*1024*1024) {this._buffer=this._buffer.subarray(index+1);this.onerror?.(new Error("MCP input exceeds size limit"));continue;}
      const line = this._buffer.toString('utf8', 0, index).replace(/\r$/, '');
      this._buffer = this._buffer.subarray(index + 1);
      if (!line.trim()) continue;
      try {
        const message = JSON.parse(line);
        this.onmessage && this.onmessage(message);
      } catch (error) {
        this.onerror && this.onerror(new Error("Invalid MCP JSON message"));
      }
    }
  }

  async start() {
    if (this._started) {
      throw new Error('StdioServerTransport already started! If using Server class, note that connect() calls start() automatically.');
    }
    this._started = true;
    this._stdin.on('data', this._ondata);
    this._stdin.on('error', this._onerror);
  }

  async close() {
    this._stdin.off('data', this._ondata);
    this._stdin.off('error', this._onerror);
    if (this._stdin.listenerCount('data') === 0) this._stdin.pause();
    this._buffer = null;
    this.onclose && this.onclose();
  }

  send(message) {
    return new Promise((resolve, reject) => {
      const json = JSON.stringify(message) + '\n';
      if (this._stdout.destroyed || this._stdout.writableEnded) {
        reject(new Error('stdout is closed'));
        return;
      }
      if (this._stdout.write(json)) {
        resolve();
      } else {
        this._stdout.once('drain', resolve);
      }
    });
  }
}
