import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

/** Minimal RFC 6455 server endpoint: text messages, ping/pong, close. No extensions. */

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP = { CONT: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };
const decoder = new TextDecoder('utf-8', { fatal: true });

export function acceptKey(key) {
  return createHash('sha1').update(key + GUID).digest('base64');
}

/** Rejects an HTTP upgrade request with a plain status line and closes the socket. */
export function rejectUpgrade(socket, status, message) {
  const body = `${message}\n`;
  try {
    socket.end(
      `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Type: text/plain\r\n` +
        `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
  } catch { /* socket already gone */ }
}

/**
 * Completes the handshake. Returns a WsConnection or null after rejecting the request.
 * The caller is responsible for origin and host policy before calling this.
 */
export function completeUpgrade(req, socket, head, { maxPayload = 32 * 1024 * 1024 } = {}) {
  const key = req.headers['sec-websocket-key'];
  const version = req.headers['sec-websocket-version'];
  const upgrade = String(req.headers.upgrade || '').toLowerCase();
  if (req.method !== 'GET' || upgrade !== 'websocket' || typeof key !== 'string') {
    rejectUpgrade(socket, 400, 'Bad Request');
    return null;
  }
  if (version !== '13') {
    rejectUpgrade(socket, 426, 'Upgrade Required');
    return null;
  }
  if (Buffer.from(key, 'base64').length !== 16) {
    rejectUpgrade(socket, 400, 'Bad Request');
    return null;
  }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
  );
  return new WsConnection(socket, head, { maxPayload });
}

export class WsConnection extends EventEmitter {
  constructor(socket, head, { maxPayload }) {
    super();
    this.socket = socket;
    this.maxPayload = maxPayload;
    this.buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    this.fragments = null;
    this.fragmentSize = 0;
    this.closed = false;
    this.closeSent = false;
    socket.setNoDelay(true);
    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('error', () => this.#finish(1006, 'socket error'));
    socket.on('close', () => this.#finish(1006, 'socket closed'));
    if (this.buffer.length) queueMicrotask(() => this.#parse());
  }

  get open() {
    return !this.closed && !this.closeSent;
  }

  send(text) {
    if (!this.open) return false;
    this.#writeFrame(OP.TEXT, Buffer.from(String(text), 'utf8'));
    return true;
  }

  sendJson(value) {
    return this.send(JSON.stringify(value));
  }

  ping(data = Buffer.alloc(0)) {
    if (this.open) this.#writeFrame(OP.PING, data);
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    if (!this.closeSent) {
      this.closeSent = true;
      const r = Buffer.from(String(reason).slice(0, 120), 'utf8');
      const payload = Buffer.alloc(2 + r.length);
      payload.writeUInt16BE(code, 0);
      r.copy(payload, 2);
      try { this.#writeFrame(OP.CLOSE, payload); } catch { /* ignore */ }
    }
    setTimeout(() => this.socket.destroy(), 1000).unref();
    this.socket.end();
    this.#finish(code, reason);
  }

  terminate() {
    this.socket.destroy();
    this.#finish(1006, 'terminated');
  }

  #finish(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', code, reason);
  }

  #writeFrame(opcode, payload) {
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    this.socket.write(Buffer.concat([header, payload]));
  }

  #fail(code, reason) {
    this.close(code, reason);
    this.buffer = Buffer.alloc(0);
  }

  #onData(chunk) {
    if (this.closed) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    this.#parse();
  }

  #parse() {
    while (!this.closed && this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (rsv) return this.#fail(1002, 'reserved bits set');
      if (!masked) return this.#fail(1002, 'client frames must be masked');
      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(this.maxPayload)) return this.#fail(1009, 'message too big');
        len = Number(big);
        offset = 10;
      }
      const isControl = opcode >= 0x8;
      if (isControl && (!fin || len > 125)) return this.#fail(1002, 'invalid control frame');
      if (!isControl && len + this.fragmentSize > this.maxPayload) return this.#fail(1009, 'message too big');
      if (this.buffer.length < offset + 4 + len) return;
      const mask = this.buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(this.buffer.subarray(offset + 4, offset + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buffer = this.buffer.subarray(offset + 4 + len);
      this.#handleFrame(fin, opcode, payload);
    }
  }

  #handleFrame(fin, opcode, payload) {
    switch (opcode) {
      case OP.PING:
        if (this.open) this.#writeFrame(OP.PONG, payload);
        return;
      case OP.PONG:
        this.emit('pong');
        return;
      case OP.CLOSE: {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        if (!this.closeSent) {
          this.closeSent = true;
          try { this.#writeFrame(OP.CLOSE, payload.length >= 2 ? payload.subarray(0, 2) : Buffer.alloc(0)); } catch { /* ignore */ }
        }
        this.socket.end();
        this.#finish(code, 'closed by peer');
        return;
      }
      case OP.TEXT:
      case OP.BINARY:
        if (this.fragments) return this.#fail(1002, 'expected continuation frame');
        if (fin) return this.#deliver(opcode, [payload]);
        this.fragments = { opcode, parts: [payload] };
        this.fragmentSize = payload.length;
        return;
      case OP.CONT:
        if (!this.fragments) return this.#fail(1002, 'unexpected continuation frame');
        this.fragments.parts.push(payload);
        this.fragmentSize += payload.length;
        if (fin) {
          const { opcode: op, parts } = this.fragments;
          this.fragments = null;
          this.fragmentSize = 0;
          this.#deliver(op, parts);
        }
        return;
      default:
        this.#fail(1002, 'unknown opcode');
    }
  }

  #deliver(opcode, parts) {
    if (opcode === OP.BINARY) return this.#fail(1003, 'binary messages are not supported');
    let text;
    try {
      text = decoder.decode(parts.length === 1 ? parts[0] : Buffer.concat(parts));
    } catch {
      return this.#fail(1007, 'invalid utf-8');
    }
    this.emit('message', text);
  }
}
