import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BROWSER_INFO, fakeBrowser, freePort, startHub, tempDir, waitFor } from './helpers.mjs';

const exec = promisify(execFile);
const server = fileURLToPath(new URL('../server/', import.meta.url));
const bin = path.join(server, 'bin', 'trap-in-chrome-mcp.js');

function fixture(t) {
  const dir = tempDir('tic-cli');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = async (args, { script = bin, port = 18727 } = {}) => {
    const { stdout } = await exec(process.execPath, [script, ...args], {
      timeout: 10000,
      env: { ...process.env, TRAP_IN_CHROME_HOME: dir, TRAP_IN_CHROME_PORT: String(port), TRAP_IN_CHROME_LOG: 'info' },
    });
    return stdout;
  };
  return { dir, run };
}

test('config prints the usual guide or a standalone JSON or Codex config even with special paths', async (t) => {
  const { dir, run } = fixture(t);
  const guide = await run(['config']);
  assert.match(guide, /Bridge port:\s+18727/);
  assert.match(guide, /claude mcp add trap-in-chrome/);

  const folder = process.platform === 'win32' ? 'Espaço de trabalho' : 'Espaço "quoted" $HOME O\'Neil\t\x7f';
  const copy = path.join(dir, folder);
  for (const file of ['src', 'bin', 'package.json']) {
    fs.cpSync(path.join(server, file), path.join(copy, file), { recursive: true });
  }
  const script = fs.realpathSync(path.join(copy, 'bin', 'trap-in-chrome-mcp.js'));
  const json = await run(['config', '--json'], { script });
  const entry = { command: process.execPath, args: [script] };
  assert.deepEqual(JSON.parse(json), { mcpServers: { 'trap-in-chrome': entry } });
  if (process.platform !== 'win32') {
    const specialGuide = await run(['config'], { script });
    assert.ok(specialGuide.trimEnd().endsWith(`'${script.replaceAll("'", "'\\''")}'`));
  }

  const toml = await run(['config', '--format', 'codex'], { script });
  assert.doesNotMatch(toml, /\x7f/);
  const [table, command, args, ...extra] = toml.trim().split('\n');
  assert.equal(table, '[mcp_servers.trap-in-chrome]');
  assert.equal(JSON.parse(command.replace(/^command = /, '')), entry.command);
  assert.deepEqual(JSON.parse(args.replace(/^args = /, '')), entry.args);
  assert.deepEqual(extra, []);
  assert.equal(fs.readdirSync(dir).length, 1, 'config leaves the user directory untouched');
});

test('standalone status reports a temporary hub and excludes the command itself', async (t) => {
  const { run } = fixture(t);
  const port = await freePort();
  const status = JSON.parse(await run(['status', '--json'], { port }));
  assert.equal(status.mode, 'hub');
  assert.equal(status.hub.port, port);
  assert.deepEqual(status.sessions, []);
  assert.deepEqual(status.browsers, []);
  assert.match(await run(['status'], { port }), /Browsers: none paired\nAgent sessions: none/);
  assert.equal((await run(['pairings'])).trim(), 'No paired browsers.');
});

test('CLI JSON exposes public pairing and status details, online and offline', async (t) => {
  const { dir, run } = fixture(t);
  assert.deepEqual(JSON.parse(await run(['pairings', '--json'])), []);
  const { hub, port, hubSecret, store } = await startHub({ dir });
  try {
    const session = { id: 'agent-1', label: 'CLI status' };
    hub.registerSession(session);
    const { code } = hub.createPairingCode();
    const { conn, credentials } = await fakeBrowser({ port, code });
    // Extra fields in saved browser metadata must stay private.
    store.update(credentials.pairingId, { browser: { ...BROWSER_INFO, key: credentials.key } });
    const read = async (cmd) => {
      const output = await run([cmd, '--json'], { port });
      for (const secret of [hubSecret, credentials.key, BROWSER_INFO.installId, code]) {
        assert.ok(!output.includes(secret), `${cmd} should omit private data`);
      }
      return JSON.parse(output);
    };
    const pairings = await read('pairings');
    assert.equal(pairings.length, 1);
    assert.equal(pairings[0].id, credentials.pairingId);
    assert.equal(pairings[0].label, BROWSER_INFO.label);
    const { name, version, platform } = BROWSER_INFO;
    assert.deepEqual(pairings[0].browser, { name, version, platform });
    for (const connected of [true, false]) {
      const status = await read('status');
      assert.equal(status.mode, 'peer');
      assert.equal(status.hub.port, port);
      assert.deepEqual(status.sessions, [session]);
      assert.equal(status.browsers.length, 1);
      const [browser] = status.browsers;
      assert.equal(browser.id, credentials.pairingId);
      assert.equal(browser.connected, connected);
      assert.equal(browser.browser, BROWSER_INFO.name);
      assert.equal(browser.browserVersion, BROWSER_INFO.version);
      assert.equal(browser.platform, BROWSER_INFO.platform);
      if (connected) {
        assert.equal(browser.extensionVersion, BROWSER_INFO.extensionVersion);
        assert.ok(browser.connectedAt);
        conn.close();
        await waitFor(() => !hub.status().browsers[0].connected);
      } else {
        assert.equal(browser.extensionVersion, null);
        assert.equal(browser.connectedAt, null);
        assert.equal(browser.createdAt, pairings[0].createdAt);
        assert.equal(browser.lastSeenAt, pairings[0].lastSeenAt);
      }
    }
  } finally {
    await hub.close();
  }
});

test('a malformed pairing file cannot leak its contents in CLI errors', async (t) => {
  const { dir, run } = fixture(t);
  fs.writeFileSync(path.join(dir, 'pairings.json'), '{"key":SECRET}');
  for (const cmd of ['pairings', 'status']) {
    await assert.rejects(run([cmd, '--json'], { port: await freePort() }), (error) => {
      assert.equal(error.code, 1);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /pairings\.json: invalid JSON/);
      assert.doesNotMatch(error.stderr, /SECRET/);
      return true;
    });
  }
});

test('unsupported output options fail before starting the bridge or writing output', async (t) => {
  const { dir, run } = fixture(t);
  for (const args of [
    ['status', '--json', '--json'], ['pairings', '--format', 'codex'], ['config', '--format'],
    ['config', '--json', '--format', 'codex'], ['config', '--format', 'unknown'],
    ['pair', '--json'], ['serve', '--json'], ['revoke', '--all', '--json'],
  ]) {
    await assert.rejects(run(args), (error) => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /Usage: trap-in-chrome-mcp/);
      return true;
    });
  }
  assert.deepEqual(fs.readdirSync(dir), []);
});
