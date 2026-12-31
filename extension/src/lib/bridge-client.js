/**
 * Browser side of the Trap in Chrome bridge. Runs in the extension background and in
 * Node tests (it only needs WebSocket and WebCrypto). Authenticates mutually with the
 * local hub: the hub must prove it knows the pairing key before any request is served.
 */

export const PROTOCOL_VERSION = 1;
export const LABELS = Object.freeze({
  pairCode: 'tic-pair-code',
  pairClient: 'tic-pair-client',
  pairServer: 'tic-pair-server',
  authClient: 'tic-auth-client',
  authServer: 'tic-auth-server',
});

const enc = new TextEncoder();

export function normalizeCode(input) {
  return String(input ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function b64url(bytes) {
  let s = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64url(text) {
  const s = String(text).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '==='.slice((s.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomNonce(bytes = 24) {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function codeKey(code) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(`${LABELS.pairCode}\n${normalizeCode(code)}`));
  return new Uint8Array(digest);
}

export async function hmac(keyBytes, ...parts) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(parts.join('\n')));
  return b64url(new Uint8Array(sig));
}

/** Constant-time comparison of two strings. */
export function sameString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export class BridgeAuthError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

const REASONS = {
  bad_code: 'That pairing code is wrong or expired. Ask your AI app for a new code.',
  unknown_pairing: 'The server no longer knows this browser. Pair again.',
  bad_mac: 'Authentication failed. Pair again.',
  too_many_browsers: 'Too many browsers are connected to the server.',
  forbidden: 'The server refused this connection.',
};

/**
 * One connection attempt. Resolves with a live, authenticated Connection.
 * `credentials` = { pairingId, key } for auth, or `code` for pairing.
 */
export function connectBridge({ url, createSocket, browserInfo, credentials, code, timeoutMs = 6000 }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let socket;
    try {
      socket = createSocket(url);
    } catch (err) {
      reject(new BridgeAuthError('offline', `Could not open ${url}: ${err.message}`));
      return;
    }
    const clientNonce = randomNonce();
    let serverNonce = null;
    let pairKey = null;
    const early = [];
    const timer = setTimeout(() => fail('offline', 'The local server did not answer.'), timeoutMs);

    function fail(reason, message) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* ignore */ }
      reject(new BridgeAuthError(reason, message));
    }

    function succeed(extra) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      resolve(new Connection(socket, { ...extra, early }));
    }

    socket.onerror = () => fail('offline', 'No Trap in Chrome server is running.');
    socket.onclose = () => fail('offline', 'The server closed the connection.');
    socket.onmessage = async (event) => {
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return fail('protocol', 'The server sent an invalid message.');
      }
      if (msg.t === 'note' || msg.t === 'req' || msg.t === 'pong') {
        early.push(event);
        return;
      }
      try {
        if (msg.t === 'hello') {
          if (msg.app !== 'trap-in-chrome') return fail('protocol', 'Another program is using the bridge port.');
          if (msg.protocol !== PROTOCOL_VERSION) {
            return fail('incompatible', `Server protocol ${msg.protocol} does not match extension protocol ${PROTOCOL_VERSION}. Update both.`);
          }
          serverNonce = String(msg.nonce);
          if (code) {
            pairKey = await codeKey(code);
            socket.send(JSON.stringify({
              t: 'pair',
              nonce: clientNonce,
              proof: await hmac(pairKey, LABELS.pairClient, serverNonce, clientNonce),
              browser: browserInfo,
            }));
          } else {
            const key = fromB64url(credentials.key);
            socket.send(JSON.stringify({
              t: 'auth',
              pairingId: credentials.pairingId,
              nonce: clientNonce,
              mac: await hmac(key, LABELS.authClient, serverNonce, clientNonce, credentials.pairingId),
              browser: browserInfo,
            }));
          }
          return;
        }
        if (msg.t === 'auth_error') return fail(msg.reason || 'rejected', REASONS[msg.reason] || `The server refused the connection (${msg.reason}).`);
        if (msg.t === 'pair_ok' && code && serverNonce) {
          const expected = await hmac(pairKey, LABELS.pairServer, serverNonce, clientNonce, msg.pairingId, msg.key);
          if (!sameString(expected, msg.proof)) return fail('server_identity', 'The server could not prove it issued this code.');
          return succeed({ credentials: { pairingId: msg.pairingId, key: msg.key }, serverVersion: null });
        }
        if (msg.t === 'auth_ok' && !code && serverNonce) {
          const key = fromB64url(credentials.key);
          const expected = await hmac(key, LABELS.authServer, serverNonce, clientNonce, credentials.pairingId);
          if (!sameString(expected, msg.mac)) return fail('server_identity', 'The server failed to prove its identity.');
          return succeed({ credentials, serverVersion: null });
        }
        fail('protocol', `Unexpected message "${msg.t}" during authentication.`);
      } catch (err) {
        fail('protocol', err.message);
      }
    };
  });
}

/** Authenticated connection: request/response from the hub, notes both ways. */
export class Connection {
  constructor(socket, { credentials, early = [] }) {
    this.socket = socket;
    this.credentials = credentials;
    this.onRequest = null; // async (method, params) => result
    this.onNote = null; // (name, data) => void
    this.onClose = null; // (code, reason) => void
    this.closed = false;
    this.started = false;
    this.backlog = [...early];
    this.lastMessageAt = Date.now();
    socket.onmessage = (event) => (this.started ? this.#onMessage(event) : this.backlog.push(event));
    socket.onclose = (event) => this.#onClosed(event?.code, event?.reason);
    socket.onerror = () => {};
  }

  /** Installs handlers and delivers messages that arrived during the handshake. */
  start({ onRequest, onNote, onClose }) {
    this.onRequest = onRequest;
    this.onNote = onNote;
    this.onClose = onClose;
    this.started = true;
    const backlog = this.backlog;
    this.backlog = [];
    for (const event of backlog) this.#onMessage(event);
    if (this.closed) onClose?.(this.closeInfo?.code, this.closeInfo?.reason);
  }

  get open() {
    return !this.closed && this.socket.readyState === 1;
  }

  send(msg) {
    if (!this.open) return false;
    this.socket.send(JSON.stringify(msg));
    return true;
  }

  note(name, data) {
    return this.send({ t: 'note', name, data });
  }

  ping() {
    return this.send({ t: 'ping' });
  }

  close(code = 1000, reason = 'closing') {
    if (this.closed) return;
    try { this.socket.close(code, reason); } catch { /* ignore */ }
    this.#onClosed(code, reason);
  }

  async #onMessage(event) {
    this.lastMessageAt = Date.now();
    let msg;
    try {
      msg = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (msg.t === 'pong') return;
    if (msg.t === 'note') return this.onNote?.(msg.name, msg.data ?? {});
    // Pairing can finish saving after a disconnect. Keep revocation notes, but never
    // replay queued page actions for a hub that can no longer receive their results.
    if (msg.t !== 'req' || !this.open) return;
    try {
      if (!this.onRequest) throw new Error('Not ready');
      const result = await this.onRequest(msg.method, msg.params ?? {});
      this.send({ t: 'res', id: msg.id, ok: true, result });
    } catch (err) {
      this.send({ t: 'res', id: msg.id, ok: false, error: { code: err.code || 'TOOL', message: err.message || String(err) } });
    }
  }

  #onClosed(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.closeInfo = { code, reason };
    if (this.started) this.onClose?.(code, reason);
  }
}
