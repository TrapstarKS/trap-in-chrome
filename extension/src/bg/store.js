import { ext } from '../lib/ext.js';
import { cleanLabel, DEFAULT_ACCESS, migrateSettings, normalizeSitePattern, SETTINGS_VERSION } from '../lib/policy.js';

export const DEFAULT_PORT = 18727;

export const DEFAULT_SETTINGS = Object.freeze({
  label: '',
  port: DEFAULT_PORT,
  tabPlacement: 'current', // 'current' window or a separate 'window'
  siteMode: DEFAULT_ACCESS.siteMode, // 'all' http(s) sites (default), or 'ask' before each new site
  tabScope: DEFAULT_ACCESS.tabScope, // 'all' regular tabs (default), or only 'agent' tabs and tabs the user shares
  allowedSites: [],
  blockedSites: [],
  settingsVersion: SETTINGS_VERSION,
});

/** Notice shown once in the popup after an upgrade changed or kept access settings. */
export async function getNotice() {
  const { notice } = await ext.storage.local.get('notice');
  return typeof notice === 'string' ? notice : null;
}

export async function setNotice(notice) {
  if (notice) await ext.storage.local.set({ notice });
  else await ext.storage.local.remove('notice');
}

let migration = null;

export async function getSettings() {
  const { settings } = await ext.storage.local.get('settings');
  const result = migrateSettings(settings, DEFAULT_SETTINGS);
  if (result.migrated) {
    // Persist once so the stored shape is explicit from now on.
    migration ??= (async () => {
      await ext.storage.local.set({ settings: result.settings });
      if (result.keptRestricted) await setNotice('upgrade-kept');
    })().finally(() => {
      migration = null;
    });
    await migration;
  }
  return result.settings;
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
  if ('siteMode' in patch) next.siteMode = patch.siteMode === 'ask' ? 'ask' : 'all';
  if ('tabScope' in patch) next.tabScope = patch.tabScope === 'agent' ? 'agent' : 'all';
  for (const key of ['allowedSites', 'blockedSites']) {
    if (key in patch) {
      const list = (patch[key] ?? []).map(normalizeSitePattern).filter(Boolean);
      next[key] = [...new Set(list)].slice(0, 500);
    }
  }
  next.settingsVersion = SETTINGS_VERSION;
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
