import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { completeUpgrade } from '../server/src/ws.js';
import { Bridge } from '../server/src/bridge.js';
import { checkUpgradePolicy } from '../server/src/hub.js';
import { PairingCodes } from '../server/src/auth.js';
import { silentLogger } from '../server/src/log.js';
import { connectBridge, Connection } from '../extension/src/lib/bridge-client.js';
import { BROWSER_INFO, EXT_ORIGIN, extSocket, fakeBrowser, freePort, rawUpgrade, startHub, tempDir, waitFor } from './helpers.mjs';

const req = (headers, url = '/bridge') => ({ url, headers });

test('upgrade policy: path, host and origin checks', () => {
  const port = 18727;
  const host = `127.0.0.1:${port}`;
  assert.deepEqual(checkUpgradePolicy(req({ host }), port), { role: 'peer' });
  assert.equal(checkUpgradePolicy(req({ host, origin: EXT_ORIGIN }), port).role, 'browser');
  assert.equal(checkUpgradePolicy(req({ host, origin: 'moz-extension://8a1c2f9e-0000-4c3b-9f1a-2b3c4d5e6f70' }), port).role, 'browser');
  assert.equal(checkUpgradePolicy(req({ host: `localhost:${port}`, origin: EXT_ORIGIN }), port).role, 'browser');
  for (const origin of ['https://evil.example', 'http://127.0.0.1:3000', 'null', 'file://', 'chrome-extension://bad/path']) {
    assert.equal(checkUpgradePolicy(req({ host, origin }), port).status, 403, origin);
  }
  assert.equal(checkUpgradePolicy(req({ host: 'evil.example' }), port).status, 403, 'DNS rebinding host');
  assert.equal(checkUpgradePolicy(req({ host: `127.0.0.1:${port + 1}` }), port).status, 403);
  assert.equal(checkUpgradePolicy(req({ host }, '/other'), port).status, 404);
});

test('web pages are refused at the HTTP layer', async () => {
  const { hub, port } = await startHub();
  assert.match(await rawUpgrade(port, { headers: { Origin: 'https://evil.example' } }), /^HTTP\/1.1 403/);
  assert.match(await rawUpgrade(port, { headers: { host: 'attacker.test:80' } }), /^HTTP\/1.1 403/);
  assert.match(await rawUpgrade(port, { headers: { Origin: EXT_ORIGIN } }), /^HTTP\/1.1 101/);
  await hub.close();
});

test('hub shutdown closes pending handshakes and ends browser waits', async (t) => {
  const { hub, port } = await startHub();
  t.after(() => hub.close());
  const socket = new WebSocket(`ws://127.0.0.1:${port}/bridge`);
  const [hello] = await once(socket, 'message');
  assert.equal(JSON.parse(hello.data).t, 'hello');
  const waiting = hub.waitForBrowser(10_000);
  const closed = once(socket, 'close');
  await hub.close();
  assert.equal(await waiting, false);
  const [event] = await closed;
  assert.equal(event.code, 1001);
});

test('pairing with a code, then reconnecting with mutual authentication', async () => {
  const { hub, port, store } = await startHub();
  const { code } = hub.createPairingCode();
  const b1 = await fakeBrowser({ port, code: code.toLowerCase() });
  assert.ok(b1.credentials.pairingId && b1.credentials.key);
  assert.equal(store.list().length, 1);
  assert.equal(store.list()[0].label, 'Test Chrome');
  await waitFor(() => hub.browsers.size === 1);
  b1.conn.close();
  await waitFor(() => hub.browsers.size === 0);

  const b2 = await fakeBrowser({ port, credentials: b1.credentials });
  await waitFor(() => hub.browsers.size === 1);
  const { result } = await hub.callBrowser({ session: { id: 's1', label: 'Agent' }, name: 'tabs_list', args: {} });
  assert.deepEqual(result, { text: 'ok tabs_list' });
  assert.equal(b2.calls[0].params.session.label, 'Agent');
  assert.equal(b2.calls[0].params.timeoutMs, 95_000, 'the browser learns how long the hub waits');
  await hub.callBrowser({ session: { id: 's1', label: 'Agent' }, name: 'tabs_list', args: {}, timeoutMs: 900_000 });
  assert.equal(b2.calls[1].params.timeoutMs, 180_000, 'local calls are clamped like peer calls');
  b2.conn.close();
  await hub.close();
});

test('a wrong code is rejected and the code burns after repeated failures', async () => {
  const { hub, port } = await startHub({ codes: new PairingCodes({ maxFailures: 2 }) });
  const { code } = hub.createPairingCode();
  await assert.rejects(fakeBrowser({ port, code: 'AAAA-AAAA' }), (err) => err.reason === 'bad_code');
  await assert.rejects(fakeBrowser({ port, code: 'BBBB-BBBB' }), (err) => err.reason === 'bad_code');
  await assert.rejects(fakeBrowser({ port, code }), (err) => err.reason === 'bad_code', 'burned code no longer works');
  await hub.close();
});

test('unknown or forged credentials are rejected', async () => {
  const { hub, port } = await startHub();
  const { code } = hub.createPairingCode();
  const b = await fakeBrowser({ port, code });
  b.conn.close();
  await assert.rejects(
    fakeBrowser({ port, credentials: { pairingId: 'nope', key: b.credentials.key } }),
    (err) => err.reason === 'unknown_pairing',
  );
  const forged = Buffer.alloc(32, 7).toString('base64url');
  await assert.rejects(
    fakeBrowser({ port, credentials: { pairingId: b.credentials.pairingId, key: forged } }),
    (err) => err.reason === 'bad_mac',
  );
  await hub.close();
});

test('the extension refuses an impostor server that cannot prove the key or code', async () => {
  const server = http.createServer();
  server.on('upgrade', (r, socket, head) => {
    const conn = completeUpgrade(r, socket, head);
    conn.sendJson({ t: 'hello', app: 'trap-in-chrome', protocol: 1, version: '0.1.0', nonce: 'n'.repeat(32) });
    conn.on('message', (text) => {
      const msg = JSON.parse(text);
      if (msg.t === 'auth') conn.sendJson({ t: 'auth_ok', mac: 'forged' });
      if (msg.t === 'pair') conn.sendJson({ t: 'pair_ok', pairingId: 'x', key: 'y', proof: 'forged' });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const url = `ws://127.0.0.1:${port}/bridge`;
  const credentials = { pairingId: 'p', key: Buffer.alloc(32, 1).toString('base64url') };
  await assert.rejects(
    connectBridge({ url, createSocket: extSocket(), browserInfo: BROWSER_INFO, credentials }),
    (err) => err.reason === 'server_identity',
  );
  await assert.rejects(
    connectBridge({ url, createSocket: extSocket(), browserInfo: BROWSER_INFO, code: 'ABCD-EFGH' }),
    (err) => err.reason === 'server_identity',
  );
  server.closeAllConnections();
  server.close();
});

test('the hub rejects a browser whose key does not match', async () => {
  const real = await startHub();
  const { code } = real.hub.createPairingCode();
  const b = await fakeBrowser({ port: real.port, code });
  b.conn.close();
  real.store.update(b.credentials.pairingId, { key: Buffer.alloc(32, 9).toString('base64url') });
  await assert.rejects(fakeBrowser({ port: real.port, credentials: b.credentials }), (err) => err.reason === 'bad_mac');
  await real.hub.close();
});

test('browser role requires an extension origin; peers require the hub secret', async () => {
  const { hub, port } = await startHub();
  const { code } = hub.createPairingCode();
  // No Origin header -> treated as a peer, so browser messages are refused.
  await assert.rejects(
    connectBridge({ url: `ws://127.0.0.1:${port}/bridge`, createSocket: (u) => new WebSocket(u), browserInfo: BROWSER_INFO, code }),
    (err) => err.reason === 'forbidden',
  );
  // A peer with the wrong secret is refused.
  const ws = new WebSocket(`ws://127.0.0.1:${port}/bridge`);
  const reason = await new Promise((resolve) => {
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.t === 'hello') ws.send(JSON.stringify({ t: 'peer', nonce: 'x'.repeat(20), mac: 'bad', session: {} }));
      if (msg.t === 'auth_error') resolve(msg.reason);
    };
  });
  assert.equal(reason, 'bad_mac');
  ws.close();
  await hub.close();
});

test('revoking a pairing disconnects the browser and notifies it', async () => {
  const { hub, port, store } = await startHub();
  const { code } = hub.createPairingCode();
  const b = await fakeBrowser({ port, code });
  await waitFor(() => hub.browsers.size === 1);
  assert.deepEqual(hub.revoke(b.credentials.pairingId), [b.credentials.pairingId]);
  assert.equal(await b.closed, 4001);
  assert.ok(b.notes.some((n) => n.name === 'revoked'));
  assert.equal(store.list().length, 0);
  await hub.close();
});

test('a disconnect before the extension is ready discards queued actions but keeps revocation', () => {
  const socket = { readyState: WebSocket.OPEN };
  const conn = new Connection(socket, {});
  const received = [];
  socket.onmessage({ data: JSON.stringify({ t: 'req', id: 'one', method: 'tool', params: { name: 'click' } }) });
  socket.onmessage({ data: JSON.stringify({ t: 'note', name: 'revoked' }) });
  socket.readyState = WebSocket.CLOSED;
  socket.onclose({ code: 4001, reason: 'pairing revoked' });
  conn.start({
    onRequest: (_method, params) => received.push(params.name),
    onNote: (name) => received.push(name),
    onClose: (code) => received.push(code),
  });
  assert.deepEqual(received, ['revoked', 4001]);
});

test('the extension can unpair itself', async () => {
  const { hub, port, store } = await startHub();
  const { code } = hub.createPairingCode();
  const b = await fakeBrowser({ port, code });
  b.conn.note('unpair', {});
  await b.closed;
  assert.equal(store.list().length, 0);
  await hub.close();
});

test('routing: no browser, one browser, several browsers', async () => {
  const { hub, port } = await startHub();
  const session = { id: 's', label: 'Agent' };
  await assert.rejects(hub.callBrowser({ session, name: 'x', args: {}, waitMs: 50 }), (e) => e.code === 'NO_BROWSER');
  const c1 = hub.createPairingCode().code;
  const b1 = await fakeBrowser({ port, code: c1, info: { ...BROWSER_INFO, installId: 'one', label: 'Chrome Work' } });
  const c2 = hub.createPairingCode().code;
  const b2 = await fakeBrowser({ port, code: c2, info: { ...BROWSER_INFO, installId: 'two', label: 'Firefox', name: 'Firefox' } });
  await waitFor(() => hub.browsers.size === 2);
  await assert.rejects(hub.callBrowser({ session, name: 'x', args: {} }), (e) => e.code === 'MULTIPLE_BROWSERS' && e.data.browsers.length === 2);
  const r = await hub.callBrowser({ browserId: 'firefox', session, name: 'x', args: {} });
  assert.equal(r.browserId, b2.credentials.pairingId);
  const r2 = await hub.callBrowser({ browserId: b1.credentials.pairingId.slice(0, 6), session, name: 'x', args: {} });
  assert.equal(r2.browserId, b1.credentials.pairingId);
  await assert.rejects(hub.callBrowser({ browserId: 'safari', session, name: 'x', args: {} }), (e) => e.code === 'BROWSER_NOT_FOUND');
  const status = hub.status();
  assert.equal(status.browsers.filter((b) => b.connected).length, 2);
  b1.conn.close();
  b2.conn.close();
  await hub.close();
});

test('tool errors from the browser come back with their message', async () => {
  const { hub, port } = await startHub();
  const { code } = hub.createPairingCode();
  await fakeBrowser({
    port,
    code,
    handler: async () => {
      throw Object.assign(new Error('Tab 7 is not available'), { code: 'TOOL' });
    },
  });
  await waitFor(() => hub.browsers.size === 1);
  await assert.rejects(hub.callBrowser({ session: { id: 's', label: 'A' }, name: 'click', args: {} }), /Tab 7 is not available/);
  await hub.close();
});

test('a request times out if the browser never answers', async () => {
  const { hub, port } = await startHub();
  const { code } = hub.createPairingCode();
  const b = await fakeBrowser({ port, code, handler: () => new Promise(() => {}) });
  await waitFor(() => hub.browsers.size === 1);
  await assert.rejects(hub.callBrowser({ session: { id: 's', label: 'A' }, name: 'x', args: {}, timeoutMs: 100 }), (e) => e.code === 'TIMEOUT');
  b.conn.close();
  await hub.close();
});

test('stopping during startup releases the port and prevents subsequent calls', async (t) => {
  const port = await freePort();
  const bridge = new Bridge({ session: { id: 's', label: 'Agent' }, log: silentLogger, version: '0.1.0', port, dir: tempDir() });
  t.after(() => bridge.stop());
  const starting = bridge.start();
  await bridge.stop();
  assert.equal(await starting, 'down');
  await assert.rejects(bridge.status(), { code: 'BRIDGE_DOWN' });
  const { hub } = await startHub({ port });
  await hub.close();
});

test('stopping cancels a peer handshake before its timeout', { timeout: 2000 }, async (t) => {
  const server = http.createServer();
  const upgraded = new Promise((resolve) => {
    server.on('upgrade', (req, socket, head) => resolve(completeUpgrade(req, socket, head)));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const bridge = new Bridge({ session: { id: 's', label: 'Agent' }, log: silentLogger, version: '0.1.0', port, dir: tempDir() });
  const starting = bridge.start();
  const conn = await upgraded;
  t.after(() => conn.terminate());
  await bridge.stop();
  assert.equal(await starting, 'down');
  assert.equal(bridge.mode, 'down');
});

test('concurrent calls retry a down bridge through a single peer connection', async (t) => {
  const dir = tempDir();
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => {
    completeUpgrade(req, socket, head).sendJson({ t: 'hello', app: 'trap-in-chrome', protocol: -1 });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const bridge = new Bridge({ session: { id: 's', label: 'Agent' }, log: silentLogger, version: '0.1.0', port, dir });
  t.after(() => bridge.stop());
  try {
    assert.equal(await bridge.start(), 'down');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  const { hub } = await startHub({ dir, port });
  t.after(() => hub.close());
  const replies = await Promise.all([bridge.status(), bridge.status(), bridge.status()]);
  assert.ok(replies.every((status) => status.mode === 'peer'));
  assert.equal(hub.peers.size, 1);
});

async function startHubWithPeer(t) {
  const { dir, port, hub } = await startHub();
  const peer = new Bridge({ session: { id: 's', label: 'Agent' }, log: silentLogger, version: '0.1.0', port, dir });
  t.after(() => peer.stop());
  t.after(() => hub.close());
  assert.equal(await peer.start(), 'peer');
  return { hub, port, peer };
}

test('a peer that exits while waiting for a browser leaves no action queued', async (t) => {
  const { hub, peer, port } = await startHubWithPeer(t);
  const click = assert.rejects(peer.call({ name: 'click', args: { ref: 'r1' } }), { code: 'DISCONNECTED' });
  await waitFor(() => hub.listenerCount('browser') === 1);
  await peer.stop();
  await click;
  await waitFor(() => hub.peers.size === 0);
  assert.equal(hub.listenerCount('browser'), 0);
  const browser = await fakeBrowser({ port, code: hub.createPairingCode().code });
  await hub.callBrowser({ session: { id: 's2', label: 'Other' }, name: 'tabs_list', args: {} });
  assert.deepEqual(browser.calls.map(({ params }) => params.name), ['tabs_list']);
});

test('a browser disconnect on a live hub does not replay a peer request', async (t) => {
  const { hub, peer, port } = await startHubWithPeer(t);
  const browser = await fakeBrowser({ port, code: hub.createPairingCode().code, handler: () => new Promise(() => {}) });
  const read = peer.call({ name: 'extract_links', args: {}, waitMs: 0 });
  await waitFor(() => browser.calls.length === 1);
  browser.conn.close();
  await assert.rejects(read, { code: 'DISCONNECTED' });
  assert.equal(peer.mode, 'peer');
});

test('failover retries extract_links on the selected browser and leaves actions interrupted', async (t) => {
  const { hub, peer, port } = await startHubWithPeer(t);
  const original = await fakeBrowser({ port, code: hub.createPairingCode().code, handler: () => new Promise(() => {}) });
  const browserId = original.credentials.pairingId;
  const calls = Promise.allSettled(['click', 'screenshot', 'extract_links'].map((name) =>
    peer.call({ browserId, name, args: { tabId: 5 } })));
  await waitFor(() => original.calls.length === 3);
  await hub.close();
  await waitFor(() => peer.mode === 'hub' && peer.hub.listenerCount('browser') > 0);
  const other = await fakeBrowser({ port, code: peer.hub.createPairingCode().code, info: { ...BROWSER_INFO, installId: 'other' } });
  const reconnected = await fakeBrowser({ port, credentials: original.credentials });
  const [click, screenshot, links] = await calls;
  assert.equal(click.reason?.code, 'DISCONNECTED');
  assert.equal(screenshot.reason?.code, 'DISCONNECTED');
  assert.equal(links.value?.browserId, browserId);
  assert.deepEqual(other.calls, []);
  assert.deepEqual(reconnected.calls.map(({ params }) => [params.name, params.args]), [['extract_links', { tabId: 5 }]]);
});

test('failover never replays an unselected read across multiple browser pairings', async (t) => {
  const { hub, peer, port } = await startHubWithPeer(t);
  const original = await fakeBrowser({ port, code: hub.createPairingCode().code, handler: () => new Promise(() => {}) });
  assert.equal(peer.store.list().length, 1); // The peer's cached list can be stale.
  const other = await fakeBrowser({ port, code: hub.createPairingCode().code, info: { ...BROWSER_INFO, installId: 'other' } });
  other.conn.close();
  await waitFor(() => hub.browsers.size === 1);

  const read = Promise.allSettled([peer.call({ name: 'extract_links', args: {} })]);
  await waitFor(() => original.calls.length === 1);
  await hub.close();
  await waitFor(() => peer.mode === 'hub');
  const first = await fakeBrowser({ port, credentials: other.credentials });
  const [result] = await read;
  assert.equal(result.reason?.code, 'DISCONNECTED');
  assert.match(result.reason.message, /browser_select/);
  assert.deepEqual(first.calls, []);
});

test('failover pins an unselected read to the sole pairing before a new browser can connect', async (t) => {
  const { hub, peer, port } = await startHubWithPeer(t);
  const original = await fakeBrowser({ port, code: hub.createPairingCode().code, handler: () => new Promise(() => {}) });
  const read = peer.call({ name: 'read_page', args: {} });
  await waitFor(() => original.calls.length === 1);
  await hub.close();
  await waitFor(() => peer.mode === 'hub' && peer.hub.listenerCount('browser') === 1);
  const other = await fakeBrowser({ port, code: peer.hub.createPairingCode().code, info: { ...BROWSER_INFO, installId: 'other' } });
  const reconnected = await fakeBrowser({ port, credentials: original.credentials });
  assert.equal((await read).browserId, original.credentials.pairingId);
  assert.deepEqual(other.calls, []);
  assert.equal(reconnected.calls.length, 1);
});

test('several MCP processes share one hub, and a peer takes over when the hub exits', async () => {
  const dir = tempDir();
  const port = await freePort();
  const a = new Bridge({ session: { id: 'sa', label: 'Agent A' }, log: silentLogger, version: '0.1.0', port, dir });
  const b = new Bridge({ session: { id: 'sb', label: 'Agent B' }, log: silentLogger, version: '0.1.0', port, dir });
  assert.equal(await a.start(), 'hub');
  assert.equal(await b.start(), 'peer');

  const { code } = await b.pairingCode();
  let browser = await fakeBrowser({ port, code });
  const creds = browser.credentials;
  await waitFor(() => a.hub.browsers.size === 1);

  const status = await b.status();
  assert.equal(status.mode, 'peer');
  assert.deepEqual(status.sessions.map((s) => s.label).sort(), ['Agent A', 'Agent B']);
  const viaPeer = await b.call({ name: 'tabs_list', args: {} });
  assert.equal(viaPeer.result.text, 'ok tabs_list');
  assert.equal(browser.calls.at(-1).params.session.label, 'Agent B');
  assert.ok(browser.notes.some((n) => n.name === 'sessions' && n.data.list.length === 2));

  b.setSessionLabel('Agent B renamed');
  await waitFor(() => browser.notes.some((n) => n.name === 'sessions' && n.data.list.some((s) => s.label === 'Agent B renamed')));

  // The hub process exits; B must take over the port and accept the browser again.
  await a.stop();
  await browser.closed;
  await waitFor(() => b.mode === 'hub', { timeout: 5000 });
  browser = await fakeBrowser({ port, credentials: creds });
  await waitFor(() => b.hub.browsers.size === 1);
  const direct = await b.call({ name: 'read_page', args: {} });
  assert.equal(direct.result.text, 'ok read_page');
  browser.conn.close();
  await b.stop();
});
