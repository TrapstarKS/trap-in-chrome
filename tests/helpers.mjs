import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Hub } from '../server/src/hub.js';
import { PairingStore } from '../server/src/pairing-store.js';
import { loadOrCreateHubSecret } from '../server/src/config.js';
import { silentLogger } from '../server/src/log.js';
import { connectBridge } from '../extension/src/lib/bridge-client.js';

export const EXT_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';

export function tempDir(name = 'tic') {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

export async function startHub({ dir = tempDir(), port = 0, codes } = {}) {
  const store = new PairingStore(dir);
  const hubSecret = loadOrCreateHubSecret(dir);
  const hub = new Hub({ port, store, hubSecret, version: '0.1.0', log: silentLogger, codes });
  await hub.listen();
  return { hub, store, dir, port: hub.port, hubSecret };
}

export function extSocket(origin = EXT_ORIGIN) {
  return (url) => new WebSocket(url, { headers: { origin } });
}

export const BROWSER_INFO = { name: 'Chrome', version: '159.0', platform: 'macOS', label: 'Test Chrome', installId: 'install-1', extensionVersion: '0.1.0' };

/** A fake browser that uses the real extension bridge client. */
export async function fakeBrowser({ port, code, credentials, info = BROWSER_INFO, handler, origin } = {}) {
  const conn = await connectBridge({
    url: `ws://127.0.0.1:${port}/bridge`,
    createSocket: extSocket(origin),
    browserInfo: info,
    code,
    credentials,
  });
  const notes = [];
  const calls = [];
  let closed = null;
  const closedPromise = new Promise((resolve) => {
    closed = resolve;
  });
  conn.start({
    onRequest: async (method, params) => {
      calls.push({ method, params });
      if (handler) return handler(method, params);
      return { text: `ok ${params.name}` };
    },
    onNote: (name, data) => notes.push({ name, data }),
    onClose: (code2) => closed(code2),
  });
  return { conn, notes, calls, closed: closedPromise, credentials: conn.credentials };
}

export async function waitFor(fn, { timeout = 3000, interval = 20 } = {}) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error('waitFor timed out');
}

/** Opens a raw TCP WebSocket handshake with arbitrary headers; returns the status line. */
export function rawUpgrade(port, { path: p = '/bridge', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let data = '';
    socket.on('data', (chunk) => {
      data += chunk.toString('latin1');
      if (data.includes('\r\n\r\n')) {
        socket.destroy();
        resolve(data.split('\r\n')[0]);
      }
    });
    socket.on('error', reject);
    const lines = [
      `GET ${p} HTTP/1.1`,
      `Host: ${headers.host ?? `127.0.0.1:${port}`}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
      'Sec-WebSocket-Version: 13',
      ...Object.entries(headers)
        .filter(([k]) => k !== 'host')
        .map(([k, v]) => `${k}: ${v}`),
    ];
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
  });
}
