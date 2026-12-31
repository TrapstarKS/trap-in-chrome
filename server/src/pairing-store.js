import path from 'node:path';
import { readJson, writeJsonPrivate } from './config.js';

/**
 * Persistent list of paired browsers. Each entry holds a 256-bit key used for mutual
 * HMAC authentication. The file is private to the current user (mode 0600).
 */
export class PairingStore {
  constructor(dir) {
    this.file = path.join(dir, 'pairings.json');
    this.data = null;
  }

  load() {
    const data = readJson(this.file, { version: 1, pairings: [] });
    if (!Array.isArray(data.pairings)) data.pairings = [];
    this.data = data;
    return data;
  }

  list() {
    return (this.data ?? this.load()).pairings;
  }

  /** Finds a pairing, re-reading the file once in case another hub process wrote it. */
  get(id) {
    let entry = this.list().find((p) => p.id === id);
    if (!entry) entry = this.load().pairings.find((p) => p.id === id);
    return entry ?? null;
  }

  add(entry) {
    this.load();
    const pairings = this.data.pairings.filter(
      (p) => p.id !== entry.id && !(entry.installId && p.installId === entry.installId),
    );
    pairings.push(entry);
    this.data.pairings = pairings;
    this.save();
    return entry;
  }

  update(id, patch) {
    this.load();
    const entry = this.data.pairings.find((p) => p.id === id);
    if (!entry) return null;
    Object.assign(entry, patch);
    this.save();
    return entry;
  }

  /** Removes pairings whose id starts with `idOrPrefix` (min 6 chars) or all when '*'. */
  remove(idOrPrefix) {
    this.load();
    const before = this.data.pairings;
    let removed;
    if (idOrPrefix === '*') {
      removed = before;
      this.data.pairings = [];
    } else {
      const key = String(idOrPrefix);
      const match = (p) => p.id === key || (key.length >= 6 && p.id.startsWith(key));
      removed = before.filter(match);
      this.data.pairings = before.filter((p) => !match(p));
    }
    if (removed.length) this.save();
    return removed.map((p) => p.id);
  }

  save() {
    writeJsonPrivate(this.file, this.data);
  }
}

export function publicPairing(p) {
  const browser = p.browser;
  return {
    id: p.id,
    label: p.label,
    browser: browser ? {
      name: browser.name ?? null,
      version: browser.version ?? null,
      platform: browser.platform ?? null,
    } : null,
    createdAt: p.createdAt,
    lastSeenAt: p.lastSeenAt ?? null,
  };
}
