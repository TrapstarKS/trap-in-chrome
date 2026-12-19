import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { TOOL_DEFINITIONS, validateArgs } from '../server/src/tools.js';
import { fakeBrowser, freePort, tempDir, waitFor } from './helpers.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(root, 'server', 'bin', 'trap-in-chrome-mcp.js');

function startServer(env) {
  const child = spawn(process.execPath, [BIN], { env: { ...process.env, TRAP_IN_CHROME_LOG: 'silent', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  const lines = [];
  let seq = 0;
  createInterface({ input: child.stdout }).on('line', (line) => {
    lines.push(line);
    const msg = JSON.parse(line);
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  });
  return {
    child,
    lines,
    request(method, params) {
      const id = ++seq;
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      return new Promise((resolve) => pending.set(id, resolve));
    },
    notify(method, params) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    },
    raw(text) {
      child.stdin.write(text + '\n');
    },
    async stop() {
      child.stdin.end();
      await new Promise((r) => child.once('exit', r));
    },
  };
}

test('tool definitions are valid and unique', () => {
  const names = new Set();
  for (const def of TOOL_DEFINITIONS) {
    assert.match(def.name, /^[a-z][a-z_]{2,40}$/);
    assert.ok(!names.has(def.name), `duplicate ${def.name}`);
    names.add(def.name);
    assert.ok(def.description.length > 20, def.name);
    assert.equal(def.inputSchema.type, 'object');
    assert.ok(def.annotations, def.name);
  }
});

test('argument validation', () => {
  const click = TOOL_DEFINITIONS.find((d) => d.name === 'click').inputSchema;
  assert.equal(validateArgs(click, { ref: 'e1' }), null);
  assert.match(validateArgs(click, { ref: 1 }), /must be a string/);
  assert.match(validateArgs(click, { button: 'side' }), /one of/);
  assert.match(validateArgs(click, { clickCount: 9 }), /<= 3/);
  assert.match(validateArgs(click, { selector: '#x' }), /not a known argument/);
  const fill = TOOL_DEFINITIONS.find((d) => d.name === 'fill_form').inputSchema;
  assert.equal(validateArgs(fill, { fields: [{ ref: 'e1', value: true }, { ref: 'e2', value: ['a', 'b'] }] }), null);
  assert.match(validateArgs(fill, { fields: [] }), /at least 1/);
  assert.match(validateArgs(fill, { fields: [{ ref: 'e1', value: { x: 1 } }] }), /unsupported type/);
});

test('0.2 schemas: tab filter, intentional close and access guidance', async () => {
  const { SERVER_INSTRUCTIONS } = await import('../server/src/tools.js');
  const list = TOOL_DEFINITIONS.find((d) => d.name === 'tabs_list').inputSchema;
  assert.equal(validateArgs(list, { query: 'docs' }), null);
  assert.match(validateArgs(list, { query: 1 }), /must be a string/);
  const close = TOOL_DEFINITIONS.find((d) => d.name === 'tab_close');
  assert.equal(validateArgs(close.inputSchema, { tabId: 4, force: true }), null);
  assert.match(validateArgs(close.inputSchema, { force: 'yes' }), /true or false/);
  assert.match(close.description, /user asked/);
  assert.equal(close.annotations.destructiveHint, true);
  for (const name of ['read_page', 'get_text', 'find', 'screenshot', 'wait_for']) {
    assert.match(TOOL_DEFINITIONS.find((d) => d.name === name).inputSchema.properties.tabId.description, /tab in front/);
  }
  assert.match(SERVER_INSTRUCTIONS, /every website and every regular tab/);
  assert.match(SERVER_INSTRUCTIONS, /Do not close the user's own tabs/);
  assert.match(SERVER_INSTRUCTIONS, /Stop/);
  assert.doesNotMatch(SERVER_INSTRUCTIONS, /evaluate|cookie/i);
});

test('MCP stdio server: handshake, tools, pairing and routing to a browser', async () => {
  const port = await freePort();
  const server = startServer({ TRAP_IN_CHROME_HOME: tempDir(), TRAP_IN_CHROME_PORT: String(port) });
  try {
    const init = await server.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'claude-code', version: '1.0.0' },
    });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.equal(init.result.serverInfo.name, 'trap-in-chrome');
    assert.ok(init.result.capabilities.tools);
    assert.match(init.result.instructions, /pairing code/);
    server.notify('notifications/initialized', {});

    const old = await server.request('initialize', { protocolVersion: '1999-01-01', capabilities: {}, clientInfo: { name: 'claude-code' } });
    assert.equal(old.result.protocolVersion, '2025-11-25', 'falls back to the latest supported version');

    assert.deepEqual((await server.request('ping', {})).result, {});
    const list = await server.request('tools/list', {});
    assert.ok(list.result.tools.length >= 20);
    assert.ok(list.result.tools.some((t) => t.name === 'extract_table'));
    assert.ok(list.result.tools.every((t) => !('browser' in t)));

    const unknown = await server.request('nope/method', {});
    assert.equal(unknown.error.code, -32601);
    server.raw('{not json');
    await waitFor(() => server.lines.some((l) => l.includes('-32700')));

    // No browser yet: status explains how to pair and shows a code.
    const status = await server.request('tools/call', { name: 'browser_status', arguments: {} });
    const text = status.result.content[0].text;
    const code = /code ([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(text)?.[1];
    assert.ok(code, text);

    const bad = await server.request('tools/call', { name: 'click', arguments: { ref: 5 } });
    assert.equal(bad.result.isError, true);
    assert.match(bad.result.content[0].text, /Invalid arguments/);

    // Pair a fake browser with the code from the tool output.
    const browser = await fakeBrowser({
      port,
      code,
      handler: async (method, params) => {
        if (params.name === 'screenshot') return { text: 'shot', image: { data: 'iVBORw0KGgo=', mimeType: 'image/png' } };
        if (params.name === 'click') throw new Error('Element e9 is no longer on the page.');
        return { text: `ran ${params.name} for ${params.session.label}` };
      },
    });

    const tabs = await server.request('tools/call', { name: 'tabs_list', arguments: {} });
    assert.equal(tabs.result.content[0].text, 'ran tabs_list for Claude Code');

    const shot = await server.request('tools/call', { name: 'screenshot', arguments: {} });
    assert.deepEqual(shot.result.content[1], { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' });

    const failed = await server.request('tools/call', { name: 'click', arguments: { ref: 'e9' } });
    assert.equal(failed.result.isError, true);
    assert.match(failed.result.content[0].text, /no longer on the page/);

    const batch = await server.request('tools/call', {
      name: 'batch',
      arguments: { steps: [{ tool: 'read_page' }, { tool: 'click', args: { ref: 'e9' } }, { tool: 'get_text' }] },
    });
    assert.equal(batch.result.isError, true);
    const batchText = batch.result.content.map((c) => c.text).join('\n');
    assert.match(batchText, /Step 1 \(read_page\): ran read_page/);
    assert.match(batchText, /Step 2 \(click\) failed/);
    assert.match(batchText, /Stopped after step 2 failed; 1 step not run\./);

    const connected = await server.request('tools/call', { name: 'browser_status', arguments: {} });
    assert.match(connected.result.content[0].text, /Test Chrome .*connected/);

    const select = await server.request('tools/call', { name: 'browser_select', arguments: { browser: 'test chrome' } });
    assert.match(select.result.content[0].text, /Selected Test Chrome/);

    browser.conn.close();
  } finally {
    await server.stop();
  }
});
