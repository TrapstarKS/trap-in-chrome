#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Bridge } from '../src/bridge.js';
import { McpServer } from '../src/mcp.js';
import { createTools, SERVER_INSTRUCTIONS } from '../src/tools.js';
import { createLogger } from '../src/log.js';
import { configDir, resolvePort } from '../src/config.js';
import { randomToken } from '../src/auth.js';
import { PairingStore, publicPairing } from '../src/pairing-store.js';
import { clientDisplayName, sessionDisplayName } from '../src/client-name.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8'));
const VERSION = pkg.version;
const SCRIPT = fileURLToPath(import.meta.url);

const HELP = `Trap in Chrome MCP server ${VERSION}

Usage: trap-in-chrome-mcp [command]

Commands:
  serve            Run the MCP server over stdio (default). Your AI app starts this.
  pair             Print a pairing code for the browser extension and wait for pairing.
  status           Show the bridge, connected browsers and agent sessions.
  pairings         List paired browsers.
  revoke <id>      Remove a paired browser by id (or id prefix). Use --all for every browser.
  config           Print the config directory, port and an MCP client config snippet.
  help, --help     Show this help.
  --version        Print the version.

Environment:
  TRAP_IN_CHROME_PORT   Loopback port for the browser bridge (default 18727).
  TRAP_IN_CHROME_HOME   Directory for pairings and the local hub secret.
  TRAP_IN_CHROME_LOG    debug | info | error | silent (default info, written to stderr).
  TRAP_IN_CHROME_SCREENSHOT_DIR
                        Folder where the screenshot tool may save images (its path
                        argument). Off unless set.
`;

async function serve() {
  const log = createLogger();
  const session = { id: randomToken(9), label: 'AI agent' };
  const bridge = new Bridge({ session, log, version: VERSION });
  bridge.start().catch((err) => log.error(err.message));
  const server = new McpServer({
    name: 'trap-in-chrome',
    title: 'Trap in Chrome',
    version: VERSION,
    instructions: SERVER_INSTRUCTIONS,
    tools: createTools({ bridge, version: VERSION }),
    log,
    // The browser shows this name in tab groups, the page indicator and the popup.
    onInitialize: (clientInfo) => bridge.setSessionLabel(clientDisplayName(clientInfo)),
  });
  const shutdown = async () => {
    await bridge.stop().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  await server.listen();
  await shutdown();
}

async function withBridge(label, fn) {
  const log = createLogger({ level: process.env.TRAP_IN_CHROME_LOG || 'error' });
  const bridge = new Bridge({ session: { id: randomToken(9), label }, log, version: VERSION });
  await bridge.start();
  try {
    return await fn(bridge);
  } finally {
    await bridge.stop();
  }
}

function printStatus(status) {
  console.log(`Bridge: 127.0.0.1:${status.hub.port} (hub pid ${status.hub.pid}, version ${status.hub.version})`);
  if (!status.browsers.length) console.log('Browsers: none paired');
  for (const b of status.browsers) {
    console.log(`  ${b.connected ? '●' : '○'} ${b.label}  id ${b.id.slice(0, 8)}  ${b.connected ? 'connected' : 'offline'}`);
  }
  const sessions = status.sessions.filter((s) => !s.label.startsWith('CLI'));
  console.log(`Agent sessions: ${sessions.length ? sessions.map((s) => sessionDisplayName(s, sessions)).join(', ') : 'none'}`);
}

async function pair() {
  await withBridge('CLI pairing', async (bridge) => {
    const before = new Set((await bridge.status()).browsers.map((b) => b.id));
    const { code, expiresAt } = await bridge.pairingCode();
    console.log(`\n  Pairing code:  ${code}\n`);
    console.log('  Click the Trap in Chrome icon in your browser toolbar and enter this code.');
    console.log(`  The code expires in ${Math.round((expiresAt - Date.now()) / 60000)} minutes. Press Ctrl+C to cancel.\n`);
    while (Date.now() < expiresAt) {
      await new Promise((r) => setTimeout(r, 1000));
      const status = await bridge.status().catch(() => null);
      const added = status?.browsers.find((b) => !before.has(b.id));
      if (added) {
        console.log(`  Paired with ${added.label} (id ${added.id.slice(0, 8)}).`);
        if (status.mode === 'hub') {
          console.log('  This command was the hub; the browser will reconnect when your AI app starts the server.');
        }
        return;
      }
    }
    console.log('  The code expired. Run the command again.');
    process.exitCode = 1;
  });
}

function pairings() {
  const store = new PairingStore(configDir());
  const list = store.load().pairings.map(publicPairing);
  if (!list.length) return console.log('No paired browsers.');
  for (const p of list) {
    console.log(`${p.id}  ${p.label}  paired ${p.createdAt}${p.lastSeenAt ? `  last seen ${p.lastSeenAt}` : ''}`);
  }
}

async function revoke(target) {
  if (!target) {
    console.error('Usage: trap-in-chrome-mcp revoke <id|--all>');
    process.exitCode = 2;
    return;
  }
  const id = target === '--all' ? '*' : target;
  await withBridge('CLI revoke', async (bridge) => {
    const { removed } = await bridge.revoke(id);
    console.log(removed.length ? `Removed ${removed.length} pairing(s).` : 'No matching pairing.');
  });
}

function config() {
  const snippet = {
    mcpServers: { 'trap-in-chrome': { command: process.execPath, args: [SCRIPT] } },
  };
  console.log(`Config directory: ${configDir()}`);
  console.log(`Bridge port:      ${resolvePort()}`);
  console.log(`Server script:    ${SCRIPT}\n`);
  console.log('MCP client config (JSON):');
  console.log(JSON.stringify(snippet, null, 2));
  console.log('\nClaude Code:');
  console.log(`  claude mcp add trap-in-chrome -- "${process.execPath}" "${SCRIPT}"`);
}

async function main(argv) {
  const [cmd = 'serve', ...rest] = argv;
  switch (cmd) {
    case 'serve':
      return serve();
    case 'pair':
      return pair();
    case 'status':
      return withBridge('CLI status', async (bridge) => printStatus(await bridge.status()));
    case 'pairings':
      return pairings();
    case 'revoke':
      return revoke(rest[0]);
    case 'config':
      return config();
    case '--version':
    case '-v':
    case 'version':
      return console.log(VERSION);
    case 'help':
    case '--help':
    case '-h':
      return console.log(HELP);
    default:
      console.error(`Unknown command "${cmd}".\n\n${HELP}`);
      process.exitCode = 2;
  }
}

const [major] = process.versions.node.split('.').map(Number);
if (major < 22 || typeof WebSocket !== 'function') {
  console.error(`Trap in Chrome needs Node.js 22 or newer (found ${process.versions.node}).`);
  process.exit(1);
}

main(process.argv.slice(2)).catch((err) => {
  console.error(`trap-in-chrome-mcp: ${err.message}`);
  process.exit(1);
});
