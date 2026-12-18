import { ext } from '../lib/ext.js';
import { cleanLabel, normalizeSitePattern } from '../lib/policy.js';

export const DEFAULT_PORT = 18727;

export const DEFAULT_SETTINGS = Object.freeze({
  label: '',
  port: DEFAULT_PORT,
  tabPlacement: 'current', // 'current' window or a separate 'window'
  siteMode: 'ask', // 'ask' before each new site, or 'all' http(s) sites
  allowedSites: [],
  blockedSites: [],
});

export async function getSettings() {
  const { settings } = await ext.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings ?? {}) };
}

/** Validates and stores a settings patch. Returns the full settings. */
export async function updateSettings(patch) {
  const current = await getSettings();
  const next = { ...current };
  if ('label' in patch) next.label = cleanLabel(patch.label, 48);
  if ('port' in patch) {
    const port = Number(patch.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Port must be a number between 1024 and 65535.');
    next.port = port;
  }
  if ('tabPlacement' in patch) next.tabPlacement = patch.tabPlacement === 'window' ? 'window' : 'current';
  if ('siteMode' in patch) next.siteMode = patch.siteMode === 'all' ? 'all' : 'ask';
  for (const key of ['allowedSites', 'blockedSites']) {
    if (key in patch) {
      const list = (patch[key] ?? []).map(normalizeSitePattern).filter(Boolean);
      next[key] = [...new Set(list)].slice(0, 500);
    }
  }
  await ext.storage.local.set({ settings: next });
  return next;
}

export async function getPairing() {
  const { pairing } = await ext.storage.local.get('pairing');
  return pairing && pairing.pairingId && pairing.key ? pairing : null;
}

export async function setPairing(pairing) {
  if (pairing) await ext.storage.local.set({ pairing });
  else await ext.storage.local.remove('pairing');
}

export async function getInstallId() {
  const { installId } = await ext.storage.local.get('installId');
  if (installId) return installId;
  const id = [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, '0')).join('');
  await ext.storage.local.set({ installId: id });
  return id;
}

export async function getPaused() {
  const { paused } = await ext.storage.local.get('paused');
  return Boolean(paused);
}

export async function setPaused(paused) {
  await ext.storage.local.set({ paused: Boolean(paused) });
}

/** storage.session when available (cleared when the browser closes), otherwise memory. */
const memory = new Map();
export const sessionStore = {
  async get(key) {
    if (ext.storage.session) {
      const data = await ext.storage.session.get(key);
      return data[key];
    }
    return memory.get(key);
  },
  async set(key, value) {
    if (ext.storage.session) await ext.storage.session.set({ [key]: value });
    else memory.set(key, value);
  },
};
