import { EventEmitter } from 'node:events';
import { BRIDGE_PATH, PROTOCOL_VERSION } from './config.js';
import { LABELS, mac, randomToken } from './auth.js';
import { BridgeError, ERR } from './errors.js';

/**
 * Connects an MCP server process to an existing hub on the same machine.
 * Authenticates with the per-user hub secret and forwards requests.
 */
export class PeerClient extends EventEmitter {
  constructor({ port, hubSecret, session, log, connectTimeoutMs = 3_000 }) {
    super();
    this.port = port;
    this.hubSecret = hubSecret;
    this.session = session;
    this.log = log;
    this.connectTimeoutMs = connectTimeoutMs;
    this.ws = null;
    this.cancelConnect = null;
    this.pending = new Map();
    this.seq = 0;
    this.pingTimer = null;
    this.hubVersion = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(`ws://127.0.0.1:${this.port}${BRIDGE_PATH}`);
      const finish = (err) => {
        if (settled) return;
        settled = true;
        this.cancelConnect = null;
        clearTimeout(timer);
        if (err) {
          try { ws.close(); } catch { /* ignore */ }
          reject(err);
        } else {
          resolve();
        }
      };
      const timer = setTimeout(
        () => finish(new BridgeError(ERR.BRIDGE_DOWN, `No Trap in Chrome hub answered on port ${this.port}.`)),
        this.connectTimeoutMs,
      );
      this.cancelConnect = () => finish(new BridgeError(ERR.BRIDGE_DOWN, 'Connection to the hub cancelled.'));
      ws.addEventListener('error', () =>
        finish(new BridgeError(ERR.BRIDGE_DOWN, `Port ${this.port} is busy but no Trap in Chrome hub answered. Another program may be using it; set TRAP_IN_CHROME_PORT to change the port.`)),
      );
      ws.addEventListener('close', () => {
        finish(new BridgeError(ERR.BRIDGE_DOWN, 'The hub closed the connection.'));
        this.#onClose();
      });
      ws.addEventListener('message', (event) => {
        let msg;
        try {
          msg = JSON.parse(String(event.data));
        } catch {
          return finish(new BridgeError(ERR.PORT_IN_USE, `Port ${this.port} answered with an unknown protocol.`));
        }
        // A late handshake reply must not revive a cancelled connection.
        if (settled) return this.#onMessage(msg);
        if (msg.t === 'hello') {
          if (msg.app !== 'trap-in-chrome' || msg.protocol !== PROTOCOL_VERSION) {
            return finish(new BridgeError(ERR.PORT_IN_USE, `Port ${this.port} runs an incompatible hub (protocol ${msg.protocol}).`));
          }
          const nonce = randomToken(24);
          ws.send(JSON.stringify({
            t: 'peer',
            nonce,
            mac: mac(Buffer.from(this.hubSecret, 'utf8'), LABELS.peer, msg.nonce, nonce),
            session: this.session,
          }));
          return;
        }
        if (msg.t === 'peer_ok') {
          this.ws = ws;
          this.hubVersion = msg.version;
          this.pingTimer = setInterval(() => this.#send({ t: 'ping' }), 20_000);
          this.pingTimer.unref();
          return finish();
        }
        if (msg.t === 'auth_error') {
          return finish(new BridgeError(ERR.BRIDGE_DOWN, `The hub rejected this process (${msg.reason}).`));
        }
      });
    });
  }

  get connected() {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  request(method, params, timeoutMs = 100_000) {
    if (!this.connected) return Promise.reject(new BridgeError(ERR.BRIDGE_DOWN, 'Not connected to the hub.'));
    const id = `p${++this.seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BridgeError(ERR.TIMEOUT, 'The hub did not answer in time.'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.#send({ t: 'req', id, method, params });
    });
  }

  close() {
    this.cancelConnect?.();
    clearInterval(this.pingTimer);
    if (this.ws) {
      try { this.ws.close(1000, 'bye'); } catch { /* ignore */ }
    }
  }

  #send(msg) {
    if (this.connected) this.ws.send(JSON.stringify(msg));
  }

  #onMessage(msg) {
    if (msg.t !== 'res') return;
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.ok) entry.resolve(msg.result);
    else entry.reject(BridgeError.from(msg.error));
  }

  #onClose() {
    const wasConnected = this.ws !== null;
    clearInterval(this.pingTimer);
    this.ws = null;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new BridgeError(ERR.DISCONNECTED, 'The hub disconnected during the call. Check the page before repeating an action.'));
    }
    this.pending.clear();
    if (wasConnected) this.emit('close');
  }
}
