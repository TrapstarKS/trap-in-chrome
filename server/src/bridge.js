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
    if (this.stopped) return Promise.resolve('down');
    if (!this.ready) this.ready = this.#elect();
    return this.ready;
  }

  async #elect() {
    // Other callers must join this election, including retries from the down state.
    this.mode = 'starting';
    for (let attempt = 0; attempt < 6 && !this.stopped; attempt++) {
      const hub = new Hub({ port: this.port, store: this.store, hubSecret: this.hubSecret, version: this.version, log: this.log });
      try {
        await hub.listen();
        if (this.stopped) {
          await hub.close();
          break;
        }
        this.hub = hub;
        this.peer = null;
        this.mode = 'hub';
        this.lastError = null;
        hub.registerSession(this.session, 'local');
        hub.on('browsers', () => this.emit('browsers'));
        this.log.info(`hub listening on 127.0.0.1:${this.port}`);
        return this.mode;
      } catch (err) {
        if (this.stopped) break;
        if (err.code !== 'EADDRINUSE') {
          this.lastError = new BridgeError(ERR.BRIDGE_DOWN, `Could not open port ${this.port}: ${err.message}`);
          break;
        }
      }
      const peer = new PeerClient({ port: this.port, hubSecret: this.hubSecret, session: this.session, log: this.log });
      this.peer = peer; // stop() can cancel a pending handshake.
      try {
        await peer.connect();
        if (this.stopped) break;
        if (!peer.connected) throw new BridgeError(ERR.BRIDGE_DOWN, 'The hub closed the connection.');
        this.hub = null;
        this.mode = 'peer';
        this.lastError = null;
        peer.once('close', () => this.#onHubLost());
        this.log.info(`joined existing hub on port ${this.port}`);
        return this.mode;
      } catch (err) {
        this.peer = null;
        if (this.stopped) break;
        this.lastError = BridgeError.from(err);
        if (err.code === ERR.PORT_IN_USE) break;
      }
      await sleep(150 + Math.random() * 350);
    }
    this.mode = 'down';
    if (this.stopped) return this.mode;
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
    if (this.mode === 'down' && !this.stopped) this.ready = this.#elect();
    await this.ready;
    if (this.stopped) throw new BridgeError(ERR.BRIDGE_DOWN, 'The local bridge has stopped.');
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
      // A selected browser normally fails fast. After election it needs time to reconnect.
      const params = { browserId, name, args, timeoutMs, waitMs: browserId && attempt === 0 ? 0 : waitMs };
      try {
        if (mode === 'hub') {
          return await this.hub.callBrowser({ ...params, session: { ...this.session } });
        }
        return await this.peer.request('call', params, timeoutMs + 5_000);
      } catch (err) {
        const e = BridgeError.from(err);
        // A browser disconnect can also surface as DISCONNECTED through a live hub.
        const hubLost = mode === 'peer' && e.code === ERR.DISCONNECTED && !this.peer?.connected;
        if (!hubLost || attempt > 0 || !this.#isReadOnly(name)) throw e;
        if (!browserId) {
          // Only the old hub knew which browser handled an unselected call. Never
          // let the order in which profiles reconnect choose the retry target.
          const { pairings } = this.store.load();
          if (pairings.length !== 1 || !pairings[0]?.id) {
            throw new BridgeError(ERR.DISCONNECTED, 'The hub disconnected. Check browser_status and choose a browser with browser_select before retrying.');
          }
          browserId = pairings[0].id;
        }
      }
    }
  }

  #isReadOnly(name) {
    // Screenshots can activate a tab, and table extraction can click through pages.
    return ['tabs_list', 'read_page', 'find', 'get_text', 'extract_links', 'status'].includes(name);
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    this.peer?.close();
    if (this.mode === 'starting') await this.ready;
    this.mode = 'down';
    if (this.hub) {
      this.hub.unregisterSession(this.session.id);
      await this.hub.close();
    }
  }
}
