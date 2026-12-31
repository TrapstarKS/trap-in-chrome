import { once } from 'node:events';

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const RPC = { PARSE: -32700, INVALID_REQUEST: -32600, METHOD_NOT_FOUND: -32601, INVALID_PARAMS: -32602, INTERNAL: -32603 };
const MAX_REQUEST_BYTES = 32 * 1024 * 1024; // Same ceiling as the browser bridge.
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function invalidRequest(id = null, message = 'Invalid Request') {
  return { jsonrpc: '2.0', id, error: { code: RPC.INVALID_REQUEST, message } };
}

// readline also splits on U+2028 and U+2029, both legal inside JSON strings. Split on
// LF only. Discard an oversized frame up to the next LF and signal it once with null.
async function* requestLines(input) {
  let line = '';
  let bytes = 0;
  for await (const chunk of input.setEncoding('utf8')) {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf('\n', start);
      if (line !== null) {
        const part = chunk.slice(start, end === -1 ? chunk.length : end);
        bytes += Buffer.byteLength(part);
        line = bytes > MAX_REQUEST_BYTES ? null : line + part;
      }
      if (end === -1) break;
      yield line;
      line = '';
      bytes = 0;
      start = end + 1;
    }
  }
  if (bytes) yield line;
}

/**
 * Minimal MCP server over newline-delimited JSON-RPC 2.0 (stdio transport).
 * Supports initialize, ping, tools/list and tools/call.
 */
export class McpServer {
  constructor({ name, title, version, instructions, tools, log, onInitialize }) {
    this.info = { name, title, version };
    this.instructions = instructions;
    this.tools = tools; // Map name -> { definition, handler }
    this.log = log;
    this.onInitialize = onInitialize;
    this.clientInfo = null;
    this.protocolVersion = null;
    this.output = null;
  }

  /** Resolve only after the last response is flushed. The CLI exits when listen returns. */
  async listen(input = process.stdin, output = process.stdout) {
    this.output = output;
    const inflight = new Set();
    let failure;
    const stopReading = (err) => {
      // stdin may already have ended when the last write fails.
      failure ??= err;
      input.destroy(err);
    };
    output.on('error', stopReading);
    try {
      for await (const line of requestLines(input)) {
        if (line !== null && !line.trim()) continue;
        if (!output.writable) throw output.errored ?? new Error('MCP output closed');
        if (output.writableNeedDrain) await once(output, 'drain');
        const p = this.handleLine(line).catch(stopReading);
        inflight.add(p);
        p.finally(() => inflight.delete(p));
      }
    } finally {
      await Promise.all(inflight);
      output.off('error', stopReading);
    }
    if (failure) throw failure;
  }

  send(message) {
    // Keep replies on one line even for clients that use readline.
    const json = JSON.stringify(message).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
    return new Promise((resolve, reject) => {
      this.output.write(json + '\n', (err) => err ? reject(err) : resolve());
    });
  }

  async handleLine(line) {
    if (line === null) return this.send(invalidRequest(null, 'Request exceeds 32 MiB.'));
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return this.send({ jsonrpc: '2.0', id: null, error: { code: RPC.PARSE, message: 'Parse error' } });
    }
    if (Array.isArray(msg)) {
      if (!msg.length) return this.send(invalidRequest());
      const replies = (await Promise.all(msg.map((m) => this.handleMessage(m)))).filter(Boolean);
      if (replies.length) return this.send(replies);
      return;
    }
    const reply = await this.handleMessage(msg);
    if (reply) return this.send(reply);
  }

  /** Returns a JSON-RPC response object, or null for notifications and responses. */
  async handleMessage(msg) {
    if (!isObject(msg)) return invalidRequest();
    const id = typeof msg.id === 'string' || Number.isSafeInteger(msg.id) ? msg.id : null;
    if (msg.jsonrpc !== '2.0') return invalidRequest(id);
    if ('result' in msg || 'error' in msg) return 'method' in msg ? invalidRequest(id) : null;
    if (typeof msg.method !== 'string') return invalidRequest(id);
    if (!('id' in msg)) {
      this.#onNotification(msg);
      return null;
    }
    if (id === null) return invalidRequest();
    const ok = (result) => ({ jsonrpc: '2.0', id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
    if ('params' in msg && !isObject(msg.params)) return fail(RPC.INVALID_PARAMS, 'Params must be an object');
    try {
      switch (msg.method) {
        case 'initialize':
          return ok(this.#initialize(msg.params ?? {}));
        case 'ping':
          return ok({});
        case 'tools/list':
          return ok({ tools: [...this.tools.values()].map((t) => t.definition) });
        case 'tools/call':
          return ok(await this.#callTool(msg.params ?? {}));
        case 'resources/list':
          return ok({ resources: [] });
        case 'prompts/list':
          return ok({ prompts: [] });
        default:
          return fail(RPC.METHOD_NOT_FOUND, `Method not found: ${msg.method}`);
      }
    } catch (err) {
      if (err instanceof RpcError) return fail(err.code, err.message);
      this.log.error(`request ${msg.method} failed: ${err.stack || err}`);
      return fail(RPC.INTERNAL, 'Internal error');
    }
  }

  #initialize(params) {
    const requested = params.protocolVersion;
    this.protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
    this.clientInfo = params.clientInfo ?? null;
    this.onInitialize?.(this.clientInfo);
    return {
      protocolVersion: this.protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: this.info,
      instructions: this.instructions,
    };
  }

  #onNotification() {
    // notifications/initialized and notifications/cancelled need no action.
  }

  async #callTool(params) {
    if (typeof params.name !== 'string') throw new RpcError(RPC.INVALID_PARAMS, 'Tool name must be a string');
    const tool = this.tools.get(params.name);
    if (!tool) throw new RpcError(RPC.INVALID_PARAMS, `Unknown tool: ${params.name}`);
    const { arguments: args = {} } = params;
    if (!isObject(args)) throw new RpcError(RPC.INVALID_PARAMS, 'Tool arguments must be an object');
    return tool.handler(args);
  }
}

export class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
