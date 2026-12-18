import { EventEmitter } from 'node:events';
import { configDir, ensureDir, loadOrCreateHubSecret, resolvePort } from './config.js';
import { PairingStore } from './pairing-store.js';
import { Hub } from './hub.js';
import { PeerClient } from './peer.js';
import { BridgeError, ERR } from './errors.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Gives one MCP session access to browsers. The first process on the machine becomes the
 * hub (owns the loopback port); later processes join it as peers. When the hub exits, a
 * peer takes over the port and browsers reconnect to it automatically.
 */
export class Bridge extends EventEmitter {
  constructor({ session, log, version, port = resolvePort(), dir = configDir() }) {
    super();
    this.session = session;
    this.log = log;
    this.version = version;
    this.port = port;
    this.dir = ensureDir(dir);
    this.store = new PairingStore(this.dir);
    this.hubSecret = loadOrCreateHubSecret(this.dir);
    this.mode = 'starting'; // 'hub' | 'peer' | 'down'
    this.hub = null;
    this.peer = null;
    this.lastError = null;
    this.stopped = false;
    this.ready = null;
    this.retryTimer = null;
  }

  start() {
    if (!this.ready) this.ready = this.#elect();
    return this.ready;
  }

  async #elect() {
    for (let attempt = 0; attempt < 6 && !this.stopped; attempt++) {
      const hub = new Hub({ port: this.port, store: this.store, hubSecret: this.hubSecret, version: this.version, log: this.log });
      try {
        await hub.listen();
        this.hub = hub;
        this.peer = null;
        this.mode = 'hub';
        this.lastError = null;
        hub.registerSession(this.session, 'local');
        hub.on('browsers', () => this.emit('browsers'));
        this.log.info(`hub listening on 127.0.0.1:${this.port}`);
        return this.mode;
      } catch (err) {
        if (err.code !== 'EADDRINUSE') {
          this.lastError = new BridgeError(ERR.BRIDGE_DOWN, `Could not open port ${this.port}: ${err.message}`);
          break;
        }
      }
      const peer = new PeerClient({ port: this.port, hubSecret: this.hubSecret, session: this.session, log: this.log });
      try {
        await peer.connect();
        this.peer = peer;
        this.hub = null;
        this.mode = 'peer';
        this.lastError = null;
        peer.once('close', () => this.#onHubLost());
        this.log.info(`joined existing hub on port ${this.port}`);
        return this.mode;
      } catch (err) {
        this.lastError = BridgeError.from(err);
        if (err.code === ERR.PORT_IN_USE) break;
      }
      await sleep(150 + Math.random() * 350);
    }
    this.mode = 'down';
    this.log.error(this.lastError?.message ?? 'bridge unavailable');
    this.#scheduleRetry();
    return this.mode;
  }

  #onHubLost() {
    if (this.stopped) return;
    this.log.info('hub went away; electing a new one');
    this.mode = 'starting';
    this.ready = sleep(Math.random() * 300).then(() => this.#elect());
  }

  #scheduleRetry() {
    if (this.stopped || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.mode === 'down') this.ready = this.#elect();
    }, 3_000);
    this.retryTimer.unref();
  }

  async #ensure() {
    await this.ready;
    if (this.mode === 'down') {
      this.ready = this.#elect();
      await this.ready;
    }
    if (this.mode === 'hub' || this.mode === 'peer') return this.mode;
    throw this.lastError ?? new BridgeError(ERR.BRIDGE_DOWN, 'The local bridge is not running.');
  }

  setSessionLabel(label) {
    this.session.label = label;
    if (this.mode === 'hub') this.hub.updateSession(this.session.id, { label });
    else if (this.mode === 'peer') this.peer.request('session.update', { label }).catch(() => {});
  }

  async status() {
    const mode = await this.#ensure();
    const status = mode === 'hub' ? this.hub.status() : await this.peer.request('status', {});
    return { ...status, mode };
  }

  async pairingCode() {
    const mode = await this.#ensure();
    return mode === 'hub' ? this.hub.createPairingCode() : this.peer.request('pairing.create', {});
  }

  async revoke(id) {
    const mode = await this.#ensure();
    if (mode === 'hub') return { removed: this.hub.revoke(id) };
    return this.peer.request('pairing.revoke', { id });
  }

  /** Runs a browser tool. Retries once if the hub changed during the call. */
  async call({ browserId, name, args, timeoutMs = 95_000, waitMs = 4_000 }) {
    for (let attempt = 0; ; attempt++) {
      const mode = await this.#ensure();
      try {
        if (mode === 'hub') {
          return await this.hub.callBrowser({ browserId, session: { ...this.session }, name, args, timeoutMs, waitMs });
        }
        return await this.peer.request('call', { browserId, name, args, timeoutMs, waitMs }, timeoutMs + 5_000);
      } catch (err) {
        const e = BridgeError.from(err);
        const hubChanged = e.code === ERR.DISCONNECTED && mode === 'peer' && attempt === 0 && this.#isReadOnly(name);
        if (!hubChanged) throw e;
        await sleep(500);
      }
    }
  }

  #isReadOnly(name) {
    return ['tabs_list', 'read_page', 'find', 'get_text', 'screenshot', 'status'].includes(name);
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    if (this.hub) {
      this.hub.unregisterSession(this.session.id);
      await this.hub.close();
    }
    if (this.peer) this.peer.close();
  }
}
