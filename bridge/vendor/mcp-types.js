// Request schema identifiers used by the bundled IMA bridge.
// The upstream @modelcontextprotocol/sdk exports full validation schemas; the
// bridge only uses these two as handler keys, so a plain object is enough.
export const ListToolsRequestSchema = Object.freeze({ method: 'tools/list' });
export const CallToolRequestSchema = Object.freeze({ method: 'tools/call' });
