import { action, ext, hasTabGroups, VERSION } from './lib/ext.js';
import { connectBridge } from './lib/bridge-client.js';
import { detectBrowser, displayOrigin, isWebUrl, normalizeSitePattern, originOf } from './lib/policy.js';
import { AgentState } from './bg/state.js';
import { SiteAccess } from './bg/sites.js';
import { createTools } from './bg/tools.js';
import { groupTab } from './bg/tabs.js';
import {
  DEFAULT_PORT,
  getInstallId,
  getPairing,
  getPaused,
  getSettings,
  setPairing,
  setPaused,
  updateSettings,
} from './bg/store.js';

const FAST_RETRY_WINDOW_MS = 3 * 60_000;
const KEEPALIVE_MS = 20_000;

const state = new AgentState();
const sites = new SiteAccess(state);
const tools = createTools({ state, sites });

const bridge = {
  conn: null,
  connecting: null,
  status: 'starting', // starting | unpaired | connecting | connected | offline | error
  message: '',
  retryDelay: 1000,
  retryTimer: null,
  fastUntil: Date.now() + FAST_RETRY_WINDOW_MS,
  keepalive: null,
};
let paused = false;

// ---------------------------------------------------------------------------
// Startup. Listeners are registered synchronously so a sleeping worker wakes for them.

const ready = (async () => {
  await state.load();
  paused = await getPaused();
  await getInstallId();
  refreshBadge();
})();

ext.alarms.create('trap-reconnect', { periodInMinutes: 0.5 });
ext.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'trap-reconnect') ensureConnected();
});
ext.runtime.onStartup?.addListener(() => ensureConnected());
ext.runtime.onInstalled?.addListener((details) => {
  if (details.reason === 'install') ext.tabs.create({ url: ext.runtime.getURL('ui/options.html#welcome') }).catch(() => {});
});

ext.tabs.onRemoved.addListener((tabId) => {
  ready.then(() => state.removeTab(tabId));
});

ext.tabs.onCreated.addListener((tab) => {
  // Tabs opened from an agent tab (window.open, target=_blank) join that agent's session.
  if (tab.openerTabId == null) return;
  const target = tab.pendingUrl || tab.url || '';
  if (target && !isWebUrl(target) && target !== 'about:blank') return; // browser and extension pages stay out
  ready.then(async () => {
    const owner = state.ownerOf(tab.openerTabId);
    if (!owner || owner.tabIds.includes(tab.id)) return;
    state.addTab(owner, tab.id, { makeCurrent: false });
    await groupTab(state, owner, tab.id);
  });
});

ext.tabs.onUpdated.addListener((tabId, info) => {
  // Badges reset on navigation in some browsers; restore them.
  if (info.status !== 'loading') return;
  ready.then(() => {
    if (state.ownerOf(tabId) || state.shared.includes(tabId)) state.badge(tabId, true);
  });
});

ext.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender).then(
    (result) => sendResponse({ ok: true, result }),
    (err) => sendResponse({ ok: false, error: err?.message || String(err) }),
  );
  return true;
});

ensureConnected();

// ---------------------------------------------------------------------------
// Bridge connection.

async function bridgeUrl() {
  const settings = await getSettings();
  return `ws://127.0.0.1:${settings.port || DEFAULT_PORT}/bridge`;
}

async function browserInfo() {
  const settings = await getSettings();
  const brands = navigator.userAgentData?.brands ?? [];
  const detected = detectBrowser(navigator.userAgent, brands);
  return {
    name: detected.name,
    version: detected.version,
    platform: detected.platform,
    label: settings.label || `${detected.name} on ${detected.platform}`,
    installId: await getInstallId(),
    extensionVersion: VERSION,
  };
}

function setStatus(status, message = '') {
  bridge.status = status;
  bridge.message = message;
  refreshBadge();
}

function refreshBadge() {
  const titles = {
    connected: 'Trap in Chrome: connected',
    connecting: 'Trap in Chrome: connecting…',
    offline: 'Trap in Chrome: waiting for the MCP server',
    unpaired: 'Trap in Chrome: not paired',
    error: 'Trap in Chrome: connection problem',
    starting: 'Trap in Chrome',
  };
  try {
    action.setTitle({ title: paused ? 'Trap in Chrome: paused' : titles[bridge.status] || 'Trap in Chrome' });
    action.setBadgeText({ text: paused ? 'OFF' : '' });
    action.setBadgeBackgroundColor({ color: paused ? '#6B6F7B' : '#E8476A' });
  } catch {
    /* ignore */
  }
}

export async function ensureConnected() {
  if (bridge.conn?.open || bridge.connecting) return bridge.connecting;
  bridge.connecting = (async () => {
    await ready;
    const credentials = await getPairing();
    if (!credentials) {
      setStatus('unpaired');
      return;
    }
    if (bridge.status !== 'connected') setStatus('connecting', bridge.message);
    try {
      const conn = await connectBridge({
        url: await bridgeUrl(),
        createSocket: (u) => new WebSocket(u),
        browserInfo: await browserInfo(),
        credentials,
      });
      attach(conn);
    } catch (err) {
      onConnectError(err);
    }
  })().finally(() => {
    bridge.connecting = null;
  });
  return bridge.connecting;
}

function attach(conn) {
  clearTimeout(bridge.retryTimer);
  bridge.conn = conn;
  bridge.retryDelay = 1000;
  setStatus('connected');
  conn.start({
    onRequest: handleRequest,
    onNote: handleNote,
    onClose: (code) => {
      if (bridge.conn !== conn) return;
      bridge.conn = null;
      clearInterval(bridge.keepalive);
      state.setActive([]);
      if (code === 4001) return; // revoked; handled by the note
      setStatus('offline', 'The MCP server stopped. It restarts when your AI app needs it.');
      bridge.fastUntil = Date.now() + FAST_RETRY_WINDOW_MS;
      scheduleRetry();
    },
  });
  clearInterval(bridge.keepalive);
  bridge.keepalive = setInterval(() => {
    if (bridge.conn?.open) bridge.conn.ping();
  }, KEEPALIVE_MS);
}

function onConnectError(err) {
  const reason = err?.reason;
  if (reason === 'unknown_pairing' || reason === 'bad_mac') {
    setPairing(null);
    setStatus('unpaired', err.message);
    return;
  }
  if (reason === 'offline') setStatus('offline', '');
  else setStatus('error', err?.message || String(err));
  scheduleRetry();
}

function scheduleRetry() {
  clearTimeout(bridge.retryTimer);
  if (Date.now() > bridge.fastUntil) return; // the alarm keeps retrying every 30 s
  bridge.retryTimer = setTimeout(() => {
    ext.runtime.getPlatformInfo?.().catch(() => {}); // keeps the worker alive while retrying
    ensureConnected();
  }, bridge.retryDelay);
  bridge.retryDelay = Math.min(Math.round(bridge.retryDelay * 1.6), 5000);
}

async function pair(code) {
  await ready;
  if (bridge.conn) {
    const old = bridge.conn;
    bridge.conn = null;
    old.close(1000, 're-pairing');
  }
  setStatus('connecting');
  try {
    const conn = await connectBridge({
      url: await bridgeUrl(),
      createSocket: (u) => new WebSocket(u),
      browserInfo: await browserInfo(),
      code,
    });
    await setPairing({ ...conn.credentials, pairedAt: new Date().toISOString() });
    attach(conn);
    return true;
  } catch (err) {
    const credentials = await getPairing();
    setStatus(credentials ? 'offline' : 'unpaired', err.message);
    if (credentials) ensureConnected();
    if (err.reason === 'offline') {
      throw new Error('No Trap in Chrome server is running. Start your AI app (it launches the server) or run "trap-in-chrome-mcp pair", then try again.');
    }
    throw err;
  }
}

async function forgetPairing() {
  if (bridge.conn?.open) {
    bridge.conn.note('unpair', {});
    await new Promise((r) => setTimeout(r, 150));
    bridge.conn?.close(1000, 'unpaired');
  }
  bridge.conn = null;
  await setPairing(null);
  state.setActive([]);
  setStatus('unpaired');
}

async function handleRequest(method, params) {
  await ready;
  if (method !== 'tool') throw new Error(`Unknown request ${method}`);
  if (paused) {
    const err = new Error('The user paused agent control in the browser. Ask the user to resume it from the Trap in Chrome toolbar button.');
    err.code = 'PAUSED';
    throw err;
  }
  return tools.run(params.session, params.name, params.args);
}

function handleNote(name, data) {
  if (name === 'sessions') state.setActive(data.list);
  else if (name === 'session_closed') state.markClosed(data.id);
  else if (name === 'revoked') {
    setPairing(null);
    setStatus('unpaired', 'The pairing was revoked on the server. Pair again to reconnect.');
  }
}

// ---------------------------------------------------------------------------
// Messages from the popup, options page, prompt window and page indicator.

async function tabSummary(tabId) {
  if (tabId == null) return null;
  const tab = await ext.tabs.get(tabId).catch(() => null);
  if (!tab) return null;
  const web = isWebUrl(tab.url);
  const owner = state.ownerOf(tab.id);
  return {
    id: tab.id,
    title: tab.title,
    url: tab.url,
    web,
    origin: web ? originOf(tab.url) : null,
    display: web ? displayOrigin(originOf(tab.url)) : null,
    site: web ? await sites.status(tab.url) : 'unsupported',
    owner: owner ? owner.label : null,
    shared: state.shared.includes(tab.id),
  };
}

async function popupState(tabId) {
  const pairing = await getPairing();
  const settings = await getSettings();
  const sessions = state.active.map((s) => ({
    id: s.id,
    label: s.label,
    tabs: state.sessions[s.id]?.tabIds.length ?? 0,
  }));
  return {
    version: VERSION,
    status: bridge.status,
    message: bridge.message,
    paired: Boolean(pairing),
    pairedAt: pairing?.pairedAt ?? null,
    label: (await browserInfo()).label,
    port: settings.port,
    paused,
    sessions,
    tab: await tabSummary(tabId),
    pending: sites.pendingList(),
    tabGroups: hasTabGroups,
  };
}

async function handleMessage(message, sender) {
  await ready;
  const type = message?.type;
  const fromExtensionPage = sender?.id === ext.runtime.id && (!sender.tab || sender.url?.startsWith(ext.runtime.getURL('')));
  if (type === 'user_stop') {
    // The Stop button in a page indicator. Only trusted clicks send this.
    if (!sender?.tab || !(state.ownerOf(sender.tab.id) || state.shared.includes(sender.tab.id))) return false;
    paused = true;
    sites.cancelPending();
    await setPaused(true);
    refreshBadge();
    return true;
  }
  if (!fromExtensionPage) throw new Error('Not allowed.');
  switch (type) {
    case 'get_state':
      ensureConnected();
      bridge.fastUntil = Date.now() + FAST_RETRY_WINDOW_MS;
      return popupState(message.tabId);
    case 'pair':
      return pair(String(message.code ?? ''));
    case 'reconnect':
      bridge.fastUntil = Date.now() + FAST_RETRY_WINDOW_MS;
      bridge.retryDelay = 1000;
      await ensureConnected();
      return popupState(message.tabId);
    case 'forget_pairing':
      await forgetPairing();
      return true;
    case 'set_paused':
      paused = Boolean(message.paused);
      if (paused) sites.cancelPending();
      await setPaused(paused);
      refreshBadge();
      return paused;
    case 'share_tab': {
      const tab = await ext.tabs.get(message.tabId);
      if (!isWebUrl(tab.url)) throw new Error('Only web pages can be shared.');
      if (state.ownerOf(tab.id)) throw new Error('This tab already belongs to an agent.');
      state.share(tab.id, Boolean(message.share));
      if (message.share) state.grant(originOf(tab.url));
      return tabSummary(tab.id);
    }
    case 'release_tab': {
      state.removeTab(message.tabId);
      state.badge(message.tabId, false);
      return tabSummary(message.tabId);
    }
    case 'set_site': {
      const origin = originOf(message.url);
      if (!origin) throw new Error('Only http(s) sites can be configured.');
      await sites.setSiteStatus(origin, message.status);
      return tabSummary(message.tabId);
    }
    case 'settings_get':
      return { settings: await getSettings(), grants: state.grants, paired: Boolean(await getPairing()), status: bridge.status, version: VERSION, label: (await browserInfo()).label };
    case 'settings_set': {
      const before = await getSettings();
      const next = await updateSettings(message.settings ?? {});
      if (next.port !== before.port && bridge.conn) {
        bridge.conn.close(1000, 'port changed');
        bridge.conn = null;
        ensureConnected();
      } else if (next.label !== before.label && bridge.conn?.open) {
        bridge.conn.note('info', await browserInfo());
      }
      return next;
    }
    case 'site_add': {
      const pattern = normalizeSitePattern(message.pattern);
      if (!pattern) throw new Error('Enter a site such as example.com or https://example.com.');
      const settings = await getSettings();
      const key = message.list === 'blocked' ? 'blockedSites' : 'allowedSites';
      return updateSettings({ [key]: [...settings[key], pattern] });
    }
    case 'site_remove': {
      const settings = await getSettings();
      const key = message.list === 'blocked' ? 'blockedSites' : 'allowedSites';
      return updateSettings({ [key]: settings[key].filter((p) => p !== message.pattern) });
    }
    case 'grants_clear':
      for (const origin of [...state.grants]) state.revokeGrant(origin);
      return true;
    case 'prompt_get':
      return sites.describe(message.id);
    case 'prompt_answer':
      return sites.answer(message.id, message.decision);
    default:
      throw new Error(`Unknown message ${type}`);
  }
}
