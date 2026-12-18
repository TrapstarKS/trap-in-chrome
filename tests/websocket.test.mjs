import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { acceptKey, completeUpgrade } from '../server/src/ws.js';

function echoServer({ maxPayload } = {}) {
  return new Promise((resolve) => {
    const server = http.createServer();
    const conns = [];
    server.on('upgrade', (req, socket, head) => {
      const conn = completeUpgrade(req, socket, head, { maxPayload });
      if (!conn) return;
      conns.push(conn);
      conn.on('message', (text) => conn.send(`echo:${text}`));
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, conns }));
  });
}

function rawClient(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let buf = Buffer.alloc(0);
    let upgraded = false;
    const frames = [];
    const waiters = [];
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        const head = buf.subarray(0, idx).toString();
        buf = buf.subarray(idx + 4);
        upgraded = true;
        if (!head.startsWith('HTTP/1.1 101')) return reject(new Error(head));
        resolve(api);
      }
      while (buf.length >= 2) {
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        if (buf.length < off + len) break;
        frames.push({ opcode: buf[0] & 0x0f, payload: buf.subarray(off, off + len) });
        buf = buf.subarray(off + len);
        while (waiters.length && frames.length) waiters.shift()(frames.shift());
      }
    });
    socket.on('error', reject);
    const api = {
      socket,
      send(opcode, payload, { fin = true, mask = true } = {}) {
        const len = payload.length;
        const header = [];
        header.push((fin ? 0x80 : 0) | opcode);
        if (len < 126) header.push((mask ? 0x80 : 0) | len);
        else {
          header.push((mask ? 0x80 : 0) | 126, len >> 8, len & 0xff);
        }
        const key = Buffer.from([1, 2, 3, 4]);
        const body = Buffer.from(payload);
        if (mask) for (let i = 0; i < body.length; i++) body[i] ^= key[i & 3];
        socket.write(Buffer.concat([Buffer.from(header), mask ? key : Buffer.alloc(0), body]));
      },
      next() {
        if (frames.length) return Promise.resolve(frames.shift());
        return new Promise((r) => waiters.push(r));
      },
    };
    socket.write(
      'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
    );
  });
}

test('accept key matches RFC 6455 example', () => {
  assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

test('interoperates with the Node.js WebSocket client', async () => {
  const { server, port } = await echoServer();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
  const big = 'x'.repeat(200_000);
  const replies = [];
  await new Promise((resolve, reject) => {
    ws.onopen = () => {
      ws.send('hello');
      ws.send('héllo ✓');
      ws.send(big);
    };
    ws.onmessage = (e) => {
      replies.push(e.data);
      if (replies.length === 3) resolve();
    };
    ws.onerror = reject;
  });
  assert.deepEqual(replies.slice(0, 2), ['echo:hello', 'echo:héllo ✓']);
  assert.equal(replies[2].length, big.length + 5);
  ws.close();
  server.close();
});

test('handles fragmented messages and ping', async () => {
  const { server, port } = await echoServer();
  const c = await rawClient(port);
  c.send(0x1, Buffer.from('frag'), { fin: false });
  c.send(0x9, Buffer.from('p'));
  const pong = await c.next();
  assert.equal(pong.opcode, 0xa);
  assert.equal(pong.payload.toString(), 'p');
  c.send(0x0, Buffer.from('ment'));
  const msg = await c.next();
  assert.equal(msg.payload.toString(), 'echo:fragment');
  c.socket.destroy();
  server.close();
});

test('rejects unmasked frames, invalid UTF-8 and oversized messages', async () => {
  const { server, port } = await echoServer({ maxPayload: 1024 });
  const cases = [
    [(c) => c.send(0x1, Buffer.from('nope'), { mask: false }), 1002],
    [(c) => c.send(0x1, Buffer.from([0xc3, 0x28])), 1007],
    [(c) => c.send(0x1, Buffer.alloc(2048, 97)), 1009],
    [(c) => c.send(0x2, Buffer.from([1, 2, 3])), 1003],
  ];
  for (const [act, code] of cases) {
    const c = await rawClient(port);
    act(c);
    const frame = await c.next();
    assert.equal(frame.opcode, 0x8);
    assert.equal(frame.payload.readUInt16BE(0), code);
    c.socket.destroy();
  }
  server.close();
});
