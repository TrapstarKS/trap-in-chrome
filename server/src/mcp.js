import { createInterface } from 'node:readline';

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const RPC = { PARSE: -32700, INVALID_REQUEST: -32600, METHOD_NOT_FOUND: -32601, INVALID_PARAMS: -32602, INTERNAL: -32603 };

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
    this.inflight = new Set();
  }

  /** Connects to streams. Resolves when input ends and in-flight calls have finished. */
  listen(input = process.stdin, output = process.stdout) {
    this.output = output;
    const rl = createInterface({ input, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const p = this.handleLine(line).catch((err) => this.log.error(`unhandled: ${err.stack || err}`));
      this.inflight.add(p);
      p.finally(() => this.inflight.delete(p));
    });
    return new Promise((resolve) => {
      rl.on('close', async () => {
        await Promise.allSettled([...this.inflight]);
        resolve();
      });
    });
  }

  send(message) {
    this.output.write(JSON.stringify(message) + '\n');
  }

  async handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return this.send({ jsonrpc: '2.0', id: null, error: { code: RPC.PARSE, message: 'Parse error' } });
    }
    if (Array.isArray(msg)) {
      const replies = (await Promise.all(msg.map((m) => this.handleMessage(m)))).filter(Boolean);
      if (replies.length) this.send(replies);
      return;
    }
    const reply = await this.handleMessage(msg);
    if (reply) this.send(reply);
  }

  /** Returns a JSON-RPC response object, or null for notifications and responses. */
  async handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
      return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: RPC.INVALID_REQUEST, message: 'Invalid Request' } };
    }
    const isRequest = 'id' in msg && msg.id !== null && typeof msg.method === 'string';
    if (!isRequest) {
      if (typeof msg.method === 'string') this.#onNotification(msg);
      return null;
    }
    const ok = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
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
    const tool = this.tools.get(params.name);
    if (!tool) throw new RpcError(RPC.INVALID_PARAMS, `Unknown tool: ${params.name}`);
    const args = params.arguments ?? {};
    if (typeof args !== 'object' || Array.isArray(args)) throw new RpcError(RPC.INVALID_PARAMS, 'Tool arguments must be an object');
    return tool.handler(args);
  }
}

export class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
