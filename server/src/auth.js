import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

/** Unambiguous alphabet without 0/O or 1/I/L: 31 symbols, so an 8-symbol code has about 40 bits. */
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const CODE_LENGTH = 8;
export const CODE_TTL_MS = 10 * 60 * 1000;
export const MAX_PAIRING_FAILURES = 5;

export const LABELS = Object.freeze({
  pairCode: 'tic-pair-code',
  pairClient: 'tic-pair-client',
  pairServer: 'tic-pair-server',
  authClient: 'tic-auth-client',
  authServer: 'tic-auth-server',
  peer: 'tic-peer',
});

export function randomToken(bytes = 32) {
  return randomBytes(bytes).toString('base64url');
}

export function generatePairingCode() {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export function normalizeCode(input) {
  return String(input ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** Key derived from a pairing code. Both sides derive it; the code itself never travels. */
export function codeKey(code) {
  return createHash('sha256').update(`${LABELS.pairCode}\n${normalizeCode(code)}`).digest();
}

/** HMAC-SHA256 over newline-joined parts, base64url encoded. */
export function mac(key, ...parts) {
  const k = typeof key === 'string' ? Buffer.from(key, 'base64url') : key;
  return createHmac('sha256', k).update(parts.join('\n')).digest('base64url');
}

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/**
 * One active pairing code at a time. The code is reused until it expires or is consumed,
 * so repeated status calls show the same code. Too many failed proofs burn the code.
 */
export class PairingCodes {
  constructor({ ttlMs = CODE_TTL_MS, maxFailures = MAX_PAIRING_FAILURES, now = Date.now } = {}) {
    this.ttlMs = ttlMs;
    this.maxFailures = maxFailures;
    this.now = now;
    this.active = null;
  }

  current() {
    if (this.active && this.active.expiresAt > this.now()) return this.active;
    this.active = null;
    return null;
  }

  getOrCreate() {
    const existing = this.current();
    if (existing) return { code: existing.code, expiresAt: existing.expiresAt };
    const code = generatePairingCode();
    this.active = { code, key: codeKey(code), expiresAt: this.now() + this.ttlMs, failures: 0 };
    return { code, expiresAt: this.active.expiresAt };
  }

  /** Returns the code key when the client proof is valid, otherwise null. */
  verify(proof, serverNonce, clientNonce) {
    const active = this.current();
    if (!active) return null;
    const expected = mac(active.key, LABELS.pairClient, serverNonce, clientNonce);
    if (safeEqual(expected, proof)) {
      this.active = null;
      return active.key;
    }
    active.failures += 1;
    if (active.failures >= this.maxFailures) this.active = null;
    return null;
  }

  clear() {
    this.active = null;
  }
}
