import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as server from '../server/src/auth.js';
import * as client from '../extension/src/lib/bridge-client.js';
import { loadOrCreateHubSecret, writeJsonPrivate } from '../server/src/config.js';
import { PairingStore } from '../server/src/pairing-store.js';
import { tempDir } from './helpers.mjs';

test('pairing codes use the unambiguous alphabet and normalize', () => {
  for (let i = 0; i < 200; i++) {
    const code = server.generatePairingCode();
    assert.match(code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    assert.ok(!/[01IOL]/.test(code.replace('-', '')));
  }
  assert.equal(server.normalizeCode(' ab cd-ef12 '), 'ABCDEF12');
  assert.equal(client.normalizeCode('abcd-ef12'), 'ABCDEF12');
});

test('server and extension derive the same code key and MACs', async () => {
  const code = 'ABCD-EFGH';
  const serverKey = server.codeKey(code);
  const clientKey = await client.codeKey('abcd efgh');
  assert.deepEqual(Buffer.from(clientKey), serverKey);
  const parts = ['tic-pair-client', 'nonceA', 'nonceB'];
  assert.equal(await client.hmac(clientKey, ...parts), server.mac(serverKey, ...parts));
  const key = server.randomToken(32);
  assert.equal(await client.hmac(client.fromB64url(key), 'x', 'y'), server.mac(key, 'x', 'y'));
});

test('labels match between server and extension', () => {
  for (const [k, v] of Object.entries(client.LABELS)) assert.equal(server.LABELS[k], v);
});

test('PairingCodes reuses the active code, expires and burns after failures', () => {
  let now = 1_000;
  const codes = new server.PairingCodes({ ttlMs: 1000, maxFailures: 3, now: () => now });
  const a = codes.getOrCreate();
  assert.equal(codes.getOrCreate().code, a.code);
  now += 1001;
  const b = codes.getOrCreate();
  assert.notEqual(b.code, undefined);
  assert.equal(codes.current().code, b.code);
  for (let i = 0; i < 3; i++) assert.equal(codes.verify('wrong', 's', 'c'), null);
  assert.equal(codes.current(), null, 'code is burned after too many failures');
  const c = codes.getOrCreate();
  const proof = server.mac(server.codeKey(c.code), server.LABELS.pairClient, 's', 'c');
  assert.ok(codes.verify(proof, 's', 'c'));
  assert.equal(codes.current(), null, 'code is single use');
});

test('safeEqual and sameString compare in constant time semantics', () => {
  assert.equal(server.safeEqual('abc', 'abc'), true);
  assert.equal(server.safeEqual('abc', 'abd'), false);
  assert.equal(server.safeEqual('abc', 'ab'), false);
  assert.equal(server.safeEqual(undefined, 'ab'), false);
  assert.equal(client.sameString('abc', 'abc'), true);
  assert.equal(client.sameString('abc', 'abx'), false);
});

test('config files are private and the hub secret is stable', { skip: process.platform === 'win32' }, () => {
  const dir = tempDir();
  const s1 = loadOrCreateHubSecret(dir);
  const s2 = loadOrCreateHubSecret(dir);
  assert.equal(s1, s2);
  assert.equal(fs.statSync(path.join(dir, 'hub.secret')).mode & 0o777, 0o600);
  writeJsonPrivate(path.join(dir, 'x.json'), { a: 1 });
  assert.equal(fs.statSync(path.join(dir, 'x.json')).mode & 0o777, 0o600);
});

test('PairingStore replaces entries from the same install and removes by prefix', () => {
  const store = new PairingStore(tempDir());
  store.add({ id: 'aaaaaaaa1111', key: 'k1', installId: 'inst', label: 'A' });
  store.add({ id: 'bbbbbbbb2222', key: 'k2', installId: 'inst', label: 'A2' });
  store.add({ id: 'cccccccc3333', key: 'k3', installId: 'other', label: 'C' });
  assert.deepEqual(store.list().map((p) => p.id), ['bbbbbbbb2222', 'cccccccc3333']);
  assert.deepEqual(store.remove('bbb'), [], 'short prefixes are refused');
  assert.deepEqual(store.remove('bbbbbb'), ['bbbbbbbb2222']);
  assert.deepEqual(store.remove('*'), ['cccccccc3333']);
  assert.equal(store.list().length, 0);
});
