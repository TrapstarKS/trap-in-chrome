import http from 'node:http';
import { EventEmitter } from 'node:events';
import { BRIDGE_PATH, PROTOCOL_VERSION } from './config.js';
import { LABELS, PairingCodes, mac, randomToken, safeEqual } from './auth.js';
import { publicPairing } from './pairing-store.js';
import { completeUpgrade, rejectUpgrade } from './ws.js';
import { BridgeError, ERR } from './errors.js';

const EXTENSION_ORIGIN = /^(chrome-extension|moz-extension|safari-web-extension):\/\/[A-Za-z0-9._-]+$/;
const AUTH_TIMEOUT_MS = 10_000;
const PRE_AUTH_MAX_CHARS = 16 * 1024;
const IDLE_LIMIT_MS = 75_000;
const MAX_BROWSERS = 16;
const MAX_PEERS = 32;

/** Classifies an upgrade request. Returns { role } or { status, message } to reject. */
export function checkUpgradePolicy(req, port) {
  const url = new URL(req.url || '/', 'http://localhost');
  if (url.pathname !== BRIDGE_PATH) return { status: 404, message: 'Not Found' };
  const host = String(req.headers.host || '').toLowerCase();
  const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
  if (!allowedHosts.includes(host)) return { status: 403, message: 'Forbidden' };
  const origin = req.headers.origin;
  if (origin === undefined) return { role: 'peer' };
  if (EXTENSION_ORIGIN.test(origin)) return { role: 'browser', origin };
  return { status: 403, message: 'Forbidden' };
}

/**
 * The hub owns the loopback port. Browser extensions and other MCP server processes
 * (peers) connect to it; tool calls from any session are routed to a browser.
 */
export class Hub extends EventEmitter {
  constructor({ port, store, hubSecret, version, log, host = '127.0.0.1', codes }) {
    super();
    this.port = port;
    this.host = host;
    this.store = store;
    this.hubSecret = hubSecret;
    this.version = version;
    this.log = log;
    this.codes = codes ?? new PairingCodes();
    this.authenticating = new Set();
    this.browsers = new Map(); // browserId -> BrowserConn
    this.peers = new Set();
    this.sessions = new Map(); // sessionId -> { session, kind }
    this.server = null;
    this.timer = null;
    this.startedAt = Date.now();
    this.seq = 0;
  }

  listen() {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        res.writeHead(426, { 'Content-Type': 'text/plain', Connection: 'close' });
        res.end('Upgrade Required\n');
      });
      server.on('upgrade', (req, socket, head) => this.#onUpgrade(req, socket, head));
      server.on('clientError', (_err, socket) => socket.destroy());
      const onError = (err) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        server.on('error', (err) => this.log.error(`hub server error: ${err.message}`));
        this.server = server;
        this.port = server.address().port;
        this.timer = setInterval(() => this.#sweep(), 20_000);
        this.timer.unref();
        resolve(this.port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen({ port: this.port, host: this.host, exclusive: true });
    });
  }

  async close() {
    clearInterval(this.timer);
    this.emit('shutdown');
    for (const conn of this.authenticating) conn.close(1001, 'hub shutting down');
    for (const b of this.browsers.values()) b.conn.close(1001, 'hub shutting down');
    for (const p of this.peers) p.conn.close(1001, 'hub shutting down');
    this.browsers.clear();
    this.peers.clear();
    if (this.server) {
      const server = this.server;
      this.server = null;
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections(); // Also release connections still sending HTTP headers.
      });
    }
  }

  // ---- sessions -------------------------------------------------------------

  registerSession(session, kind = 'local') {
    this.sessions.set(session.id, { session: { ...session }, kind });
    this.#broadcastSessions();
  }

  updateSession(id, patch) {
    const entry = this.sessions.get(id);
    if (!entry) return;
    Object.assign(entry.session, patch);
    this.#broadcastSessions();
  }

  unregisterSession(id) {
    if (!this.sessions.delete(id)) return;
    this.#broadcastSessions();
    for (const b of this.browsers.values()) b.conn.sendJson({ t: 'note', name: 'session_closed', data: { id } });
  }

  sessionList() {
    return [...this.sessions.values()].map(({ session }) => ({ id: session.id, label: session.label }));
  }

  #broadcastSessions() {
    const list = this.sessionList();
    for (const b of this.browsers.values()) b.conn.sendJson({ t: 'note', name: 'sessions', data: { list } });
  }

  // ---- status and pairing ---------------------------------------------------

  createPairingCode() {
    return this.codes.getOrCreate();
  }

  status() {
    const browserDetails = (info) => ({
      browser: info?.name ?? null,
      browserVersion: info?.version ?? null,
      platform: info?.platform ?? null,
    });
    const connected = [...this.browsers.values()].map((b) => ({
      id: b.id,
      label: b.info.label || b.info.name || 'Browser',
      ...browserDetails(b.info),
      extensionVersion: b.info.extensionVersion ?? null,
      connected: true,
      connectedAt: b.connectedAt,
    }));
    const offline = this.store
      .load()
      .pairings.filter((p) => !this.browsers.has(p.id))
      .map((p) => ({
        id: p.id,
        label: p.label,
        ...browserDetails(p.browser),
        extensionVersion: null,
        connected: false,
        connectedAt: null,
        createdAt: p.createdAt,
        lastSeenAt: p.lastSeenAt ?? null,
      }));
    return {
      hub: { port: this.port, pid: process.pid, version: this.version, startedAt: this.startedAt },
      browsers: [...connected, ...offline],
      sessions: this.sessionList(),
    };
  }

  revoke(idOrPrefix) {
    const removed = this.store.remove(idOrPrefix);
    for (const id of removed) {
      const b = this.browsers.get(id);
      if (b) {
        b.conn.sendJson({ t: 'note', name: 'revoked', data: {} });
        b.conn.close(4001, 'pairing revoked');
      }
    }
    return removed;
  }

  // ---- routing ----------------------------------------------------------------

  connectedBrowsers() {
    return [...this.browsers.values()];
  }

  resolveBrowser(browserId) {
    const list = this.connectedBrowsers();
    if (browserId) {
      const key = String(browserId).toLowerCase();
      const found =
        list.find((b) => b.id === browserId) ||
        list.find((b) => key.length >= 4 && b.id.toLowerCase().startsWith(key)) ||
        list.find((b) => (b.info.label || '').toLowerCase() === key);
      if (found) return found;
      throw new BridgeError(ERR.BROWSER_NOT_FOUND, `Browser "${browserId}" is not connected.`);
    }
    if (list.length === 1) return list[0];
    if (list.length === 0) throw new BridgeError(ERR.NO_BROWSER, 'No browser is connected.');
    throw new BridgeError(
      ERR.MULTIPLE_BROWSERS,
      'Several browsers are connected. Choose one with browser_select.',
      { browsers: list.map((b) => ({ id: b.id, label: b.info.label })) },
    );
  }

  waitForBrowser(ms, browserId, peerConn) {
    if (browserId ? this.browsers.has(browserId) : this.browsers.size > 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (value) => {
        clearTimeout(timer);
        this.removeListener('browser', onBrowser);
        this.removeListener('shutdown', onShutdown);
        peerConn?.removeListener('close', onShutdown);
        resolve(value);
      };
      const onBrowser = (browser) => {
        if (!browserId || browser.id === browserId) done(true);
      };
      const onShutdown = () => done(false);
      const timer = setTimeout(() => done(false), ms);
      this.on('browser', onBrowser);
      this.on('shutdown', onShutdown);
      peerConn?.on('close', onShutdown);
    });
  }

  /**
   * Sends a tool call to a browser on behalf of a session. The browser learns how long the hub
   * waits, so long tools (extract_table) stop before the caller has given up.
   */
  async callBrowser({ browserId, session, name, args, timeoutMs = 95_000, waitMs = browserId ? 0 : 4_000, peerConn }) {
    if (waitMs > 0) {
      const connected = await this.waitForBrowser(waitMs, browserId, peerConn);
      if (peerConn && !peerConn.open) throw new BridgeError(ERR.DISCONNECTED, 'The requesting session ended.');
      if (!connected && browserId) throw new BridgeError(ERR.BROWSER_NOT_FOUND, `Browser "${browserId}" is not connected.`);
    }
    const browser = this.resolveBrowser(browserId);
    const ms = clampTimeout(timeoutMs);
    const result = await browser.request('tool', { session, name, args: args ?? {}, timeoutMs: ms }, ms);
    return { browserId: browser.id, browserLabel: browser.info.label, result };
  }

  // ---- connections --------------------------------------------------------------

  #onUpgrade(req, socket, head) {
    const policy = checkUpgradePolicy(req, this.port);
    if (!policy.role) {
      this.log.debug(`rejected upgrade (${policy.status}) origin=${req.headers.origin ?? '-'}`);
      return rejectUpgrade(socket, policy.status, policy.message);
    }
    const conn = completeUpgrade(req, socket, head);
    if (!conn) return;
    this.authenticating.add(conn);
    const nonce = randomToken(24);
    const state = { role: policy.role, origin: policy.origin, nonce, authed: false, lastSeen: Date.now() };
    const authTimer = setTimeout(() => {
      if (!state.authed) conn.close(4008, 'authentication timeout');
    }, AUTH_TIMEOUT_MS);
    conn.on('close', () => {
      clearTimeout(authTimer);
      this.authenticating.delete(conn);
    });
    conn.on('message', (text) => {
      state.lastSeen = Date.now();
      if (state.authed) return;
      this.authenticating.delete(conn);
      clearTimeout(authTimer);
      if (text.length > PRE_AUTH_MAX_CHARS) return conn.close(1009, 'message too big');
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        return conn.close(1007, 'invalid json');
      }
      try {
        this.#authenticate(conn, state, msg);
      } catch (err) {
        this.log.error(`auth handling failed: ${err.message}`);
        conn.close(1011, 'internal error');
      }
    });
    conn.sendJson({ t: 'hello', app: 'trap-in-chrome', protocol: PROTOCOL_VERSION, version: this.version, nonce });
  }

  #authenticate(conn, state, msg) {
    const fail = (reason) => {
      conn.sendJson({ t: 'auth_error', reason });
      conn.close(4003, reason);
    };
    const clientNonce = typeof msg.nonce === 'string' ? msg.nonce : '';
    if (clientNonce.length < 16 || clientNonce.length > 128) return fail('bad_nonce');

    if (msg.t === 'peer') {
      if (state.role !== 'peer') return fail('forbidden');
      if (this.peers.size >= MAX_PEERS) return fail('too_many_peers');
      const expected = mac(Buffer.from(this.hubSecret, 'utf8'), LABELS.peer, state.nonce, clientNonce);
      if (!safeEqual(expected, msg.mac)) return fail('bad_mac');
      state.authed = true;
      return this.#attachPeer(conn, msg.session);
    }

    if (state.role !== 'browser') return fail('forbidden');
    if (this.browsers.size >= MAX_BROWSERS) return fail('too_many_browsers');
    const info = sanitizeBrowserInfo(msg.browser);

    if (msg.t === 'pair') {
      const key = this.codes.verify(String(msg.proof ?? ''), state.nonce, clientNonce);
      if (!key) return fail('bad_code');
      const entry = this.store.add({
        id: randomToken(12),
        key: randomToken(32),
        label: info.label || info.name || 'Browser',
        browser: { name: info.name, version: info.version, platform: info.platform },
        installId: info.installId || null,
        createdAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
      });
      state.authed = true;
      conn.sendJson({
        t: 'pair_ok',
        pairingId: entry.id,
        key: entry.key,
        proof: mac(key, LABELS.pairServer, state.nonce, clientNonce, entry.id, entry.key),
      });
      this.log.info(`paired new browser "${entry.label}" (${entry.id.slice(0, 8)})`);
      this.emit('paired', publicPairing(entry));
      return this.#attachBrowser(conn, entry.id, info);
    }

    if (msg.t === 'auth') {
      const entry = typeof msg.pairingId === 'string' ? this.store.get(msg.pairingId) : null;
      if (!entry) return fail('unknown_pairing');
      const expected = mac(entry.key, LABELS.authClient, state.nonce, clientNonce, entry.id);
      if (!safeEqual(expected, msg.mac)) return fail('bad_mac');
      state.authed = true;
      conn.sendJson({ t: 'auth_ok', mac: mac(entry.key, LABELS.authServer, state.nonce, clientNonce, entry.id) });
      const patch = { lastSeenAt: new Date().toISOString() };
      if (info.label && info.label !== entry.label) patch.label = info.label;
      try { this.store.update(entry.id, patch); } catch (err) { this.log.debug(`could not update pairing: ${err.message}`); }
      return this.#attachBrowser(conn, entry.id, info.label ? info : { ...info, label: entry.label });
    }

    return fail('unexpected_message');
  }

  #attachBrowser(conn, id, info) {
    const previous = this.browsers.get(id);
    if (previous) previous.conn.close(4002, 'replaced by a new connection');
    const browser = new BrowserConn(conn, id, info, () => this.seq++);
    this.browsers.set(id, browser);
    conn.on('message', (text) => browser.onMessage(text, this));
    conn.on('pong', () => { browser.lastSeen = Date.now(); });
    conn.on('close', () => {
      browser.failAll(new BridgeError(ERR.DISCONNECTED, 'The browser disconnected during the call.'));
      if (this.browsers.get(id) === browser) {
        this.browsers.delete(id);
        this.log.info(`browser disconnected: ${browser.info.label}`);
        this.emit('browsers');
      }
    });
    conn.sendJson({ t: 'note', name: 'sessions', data: { list: this.sessionList() } });
    this.log.info(`browser connected: ${info.label || info.name} (${id.slice(0, 8)})`);
    this.emit('browser', browser);
    this.emit('browsers');
  }

  #attachPeer(conn, rawSession) {
    const session = sanitizeSession(rawSession);
    const peer = { conn, session, lastSeen: Date.now() };
    this.peers.add(peer);
    this.registerSession(session, 'peer');
    conn.sendJson({ t: 'peer_ok', version: this.version, port: this.port });
    conn.on('message', (text) => this.#onPeerMessage(peer, text));
    conn.on('pong', () => { peer.lastSeen = Date.now(); });
    conn.on('close', () => {
      this.peers.delete(peer);
      this.unregisterSession(peer.session.id);
    });
  }

  async #onPeerMessage(peer, text) {
    peer.lastSeen = Date.now();
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.t === 'ping') return peer.conn.sendJson({ t: 'pong' });
    if (msg.t !== 'req') return;
    const reply = (ok, payload) =>
      peer.conn.sendJson(ok ? { t: 'res', id: msg.id, ok: true, result: payload } : { t: 'res', id: msg.id, ok: false, error: payload });
    try {
      const p = msg.params ?? {};
      switch (msg.method) {
        case 'status':
          return reply(true, this.status());
        case 'pairing.create':
          return reply(true, this.createPairingCode());
        case 'pairing.revoke':
          return reply(true, { removed: this.revoke(p.id) });
        case 'session.update':
          peer.session = { ...peer.session, ...sanitizeSession({ ...peer.session, ...p }) };
          this.updateSession(peer.session.id, { label: peer.session.label });
          return reply(true, {});
        case 'call': {
          const result = await this.callBrowser({
            peerConn: peer.conn,
            browserId: p.browserId,
            session: peer.session,
            name: p.name,
            args: p.args,
            timeoutMs: clampTimeout(p.timeoutMs),
            waitMs: Math.min(Number(p.waitMs) || 0, 10_000),
          });
          return reply(true, result);
        }
        default:
          return reply(false, { code: ERR.BAD_REQUEST, message: `Unknown method ${msg.method}` });
      }
    } catch (err) {
      reply(false, BridgeError.from(err).toJSON());
    }
  }

  #sweep() {
    const now = Date.now();
    for (const b of this.browsers.values()) {
      if (now - b.lastSeen > IDLE_LIMIT_MS) b.conn.terminate();
      else b.conn.ping();
    }
    for (const p of this.peers) {
      if (now - p.lastSeen > IDLE_LIMIT_MS) p.conn.terminate();
      else p.conn.ping();
    }
  }
}

class BrowserConn {
  constructor(conn, id, info, nextId) {
    this.conn = conn;
    this.id = id;
    this.info = info;
    this.nextId = nextId;
    this.pending = new Map();
    this.connectedAt = new Date().toISOString();
    this.lastSeen = Date.now();
  }

  request(method, params, timeoutMs) {
    const id = `h${this.nextId()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BridgeError(ERR.TIMEOUT, `The browser did not answer within ${Math.round(timeoutMs / 1000)} s.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      if (!this.conn.sendJson({ t: 'req', id, method, params })) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new BridgeError(ERR.DISCONNECTED, 'The browser connection is closed.'));
      }
    });
  }

  onMessage(text, hub) {
    this.lastSeen = Date.now();
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.t === 'ping') return this.conn.sendJson({ t: 'pong' });
    if (msg.t === 'res') {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new BridgeError(msg.error?.code || ERR.TOOL, msg.error?.message || 'Browser error', msg.error?.data));
      return;
    }
    if (msg.t === 'note') {
      if (msg.name === 'info') {
        this.info = { ...this.info, ...sanitizeBrowserInfo(msg.data) };
        if (this.info.label) {
          try { hub.store.update(this.id, { label: this.info.label }); } catch { /* ignore */ }
        }
        hub.emit('browsers');
      } else if (msg.name === 'unpair') {
        hub.revoke(this.id);
      }
    }
  }

  failAll(err) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }
}

function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

export function sanitizeBrowserInfo(raw) {
  const b = raw && typeof raw === 'object' ? raw : {};
  return {
    name: cleanText(b.name, 40),
    version: cleanText(b.version, 40),
    platform: cleanText(b.platform, 40),
    label: cleanText(b.label, 60),
    installId: cleanText(b.installId, 64),
    extensionVersion: cleanText(b.extensionVersion, 20),
  };
}

export function sanitizeSession(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  return {
    id: cleanText(s.id, 64) || randomToken(9),
    label: cleanText(s.label, 48) || 'AI agent',
  };
}

/** The longest a single tool call may take, for local sessions and peers alike. */
export const MAX_CALL_MS = 180_000;

export function clampTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 95_000;
  return Math.min(Math.max(n, 1_000), MAX_CALL_MS);
}
