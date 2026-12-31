import { action, ext, hasTabGroups, VERSION } from './lib/ext.js';
import { connectBridge } from './lib/bridge-client.js';
import { detectBrowser, displayOrigin, isFullAccess, isRegularTab, isWebUrl, normalizeSitePattern, originOf, siteDecision } from './lib/policy.js';
import { Activity } from './bg/activity.js';
import { AgentState } from './bg/state.js';
import { SiteAccess } from './bg/sites.js';
import { createTools } from './bg/tools.js';
import { agentTabsCreated, groupTab } from './bg/tabs.js';
import { hideIndicator, showIndicator } from './bg/page.js';
import {
  DEFAULT_PORT,
  getInstallId,
  getNotice,
  getPairing,
  getPaused,
  getSettings,
  setNotice,
  setPairing,
  setPaused,
  updateSettings,
} from './bg/store.js';

const FAST_RETRY_WINDOW_MS = 3 * 60_000;
const KEEPALIVE_MS = 20_000;

const state = new AgentState();
const sites = new SiteAccess(state, () => paused || !bridge.conn?.open);
const activity = new Activity({ state, sites, show: showIndicator, hide: hideIndicator, isPaused: () => paused });
const tools = createTools({ state, sites, activity, isPaused: () => paused });

const bridge = {
  conn: null,
  connecting: null,
  pairing: false,
  generation: 0,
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
  await getSettings(); // migrates settings saved by an earlier release
  // A restarted worker forgets which user tabs showed activity: clear their badges.
  for (const tab of await ext.tabs.query({}).catch(() => [])) {
    if (!state.ownerOf(tab.id) && !state.shared.includes(tab.id)) state.badge(tab.id, false);
  }
  refreshBadge();
})();

ext.alarms.create('trap-reconnect', { periodInMinutes: 0.5 });
ext.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== 'trap-reconnect') return;
  ensureConnected();
  if (bridge.conn?.open) ready.then(sweepEndedSessions);
});
ext.runtime.onStartup?.addListener(() => ensureConnected());
ext.runtime.onInstalled?.addListener((details) => {
  if (details.reason === 'install') ext.tabs.create({ url: ext.runtime.getURL('ui/options.html#welcome') }).catch(() => {});
  if (details.reason === 'update' && /^0\.1\./.test(details.previousVersion ?? '')) {
    // Tell the user once what the 0.2 access defaults mean for them.
    ready.then(async () => {
      if (await getNotice()) return;
      await setNotice(isFullAccess(await getSettings()) ? 'upgrade-full' : 'upgrade-kept');
    });
  }
});

ext.tabs.onRemoved.addListener((tabId) => {
  ready.then(() => {
    activity.forget(tabId);
    state.removeTab(tabId);
  });
});

ext.tabs.onCreated.addListener((tab) => {
  // Tabs opened from an agent tab (window.open, target=_blank) join that agent's session.
  if (tab.openerTabId == null) return;
  const target = tab.pendingUrl || tab.url || '';
  if (target && !isWebUrl(target) && target !== 'about:blank') return; // browser and extension pages stay out
  ready.then(async () => {
    await agentTabsCreated(); // a tab an agent is opening belongs to that agent, whatever its opener
    if (state.ownerOf(tab.id)) return;
    const owner = state.ownerOf(tab.openerTabId);
    if (!owner) return;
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
  const working = state.active.find((s) => activity.forSession(s.id));
  const titles = {
    connected: 'Trap in Chrome: connected',
    connecting: 'Trap in Chrome: connecting…',
    offline: 'Trap in Chrome: waiting for the MCP server',
    unpaired: 'Trap in Chrome: not paired',
    error: 'Trap in Chrome: connection problem',
    starting: 'Trap in Chrome',
  };
  try {
    const title = paused
      ? 'Trap in Chrome: paused'
      : bridge.status === 'connected' && working
        ? `Trap in Chrome: ${working.label} is working`
        : titles[bridge.status] || 'Trap in Chrome';
    action.setTitle({ title });
    action.setBadgeText({ text: paused ? 'OFF' : '' });
    action.setBadgeBackgroundColor({ color: paused ? '#6B6F7B' : '#E8476A' });
  } catch {
    /* ignore */
  }
}

export async function ensureConnected() {
  if (bridge.conn?.open || bridge.connecting || bridge.pairing) return bridge.connecting;
  const generation = bridge.generation;
  bridge.connecting = (async () => {
    await ready;
    const credentials = await getPairing();
    if (generation !== bridge.generation) return;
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
      if (generation !== bridge.generation) return conn.close(1000, 'cancelled');
      attach(conn);
    } catch (err) {
      if (generation === bridge.generation) onConnectError(err);
    }
  })().finally(() => {
    if (generation === bridge.generation) bridge.connecting = null;
  });
  return bridge.connecting;
}

function detach() {
  // Forget, re-pair and port changes also invalidate any unfinished handshake.
  bridge.generation++;
  bridge.connecting = null;
  bridge.conn = null;
  clearTimeout(bridge.retryTimer);
  clearInterval(bridge.keepalive);
  state.setActive([]);
  sites.cancelPending();
  activity.hideAll({ paused: true });
}

function attach(conn) {
  clearTimeout(bridge.retryTimer);
  bridge.conn = conn;
  bridge.retryDelay = 1000;
  setStatus('connected');
  conn.start({
    onRequest: (method, params) => handleRequest(conn, method, params),
    onNote: (name, data) => {
      if (bridge.conn === conn) handleNote(name, data);
    },
    onClose: (code) => {
      if (bridge.conn !== conn) return;
      detach();
      if (code === 4001) return; // revoked; handled by the note
      setStatus('offline', 'The MCP server stopped. It restarts when your AI app needs it.');
      bridge.fastUntil = Date.now() + FAST_RETRY_WINDOW_MS;
      scheduleRetry();
    },
  });
  if (bridge.conn !== conn || !conn.open) return;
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
  if (bridge.pairing) throw new Error('Pairing is already in progress.');
  const old = bridge.conn;
  detach();
  old?.close(1000, 're-pairing');
  const generation = bridge.generation;
  bridge.pairing = true;
  setStatus('connecting');
  let conn;
  try {
    conn = await connectBridge({
      url: await bridgeUrl(),
      createSocket: (u) => new WebSocket(u),
      browserInfo: await browserInfo(),
      code,
    });
    if (generation !== bridge.generation) throw new Error('Pairing was cancelled.');
    await setPairing({ ...conn.credentials, pairedAt: new Date().toISOString() });
    if (generation !== bridge.generation) throw new Error('Pairing was cancelled.');
    attach(conn);
    return true;
  } catch (err) {
    if (conn?.open) {
      conn.note('unpair', {});
      conn.close(1000, 'pairing cancelled');
    }
    const credentials = await getPairing();
    if (generation !== bridge.generation) {
      // Forget can finish before the browser completes an earlier storage write.
      if (conn && credentials?.pairingId === conn.credentials.pairingId) await setPairing(null);
      throw err;
    }
    setStatus(credentials ? 'offline' : 'unpaired', err.message);
    if (credentials) scheduleRetry();
    if (err.reason === 'offline') {
      throw new Error('No Trap in Chrome server is running. Start your AI app (it launches the server) or run "trap-in-chrome-mcp pair", then try again.');
    }
    throw err;
  } finally {
    bridge.pairing = false;
  }
}

async function forgetPairing() {
  const old = bridge.conn;
  detach();
  if (old?.open) old.note('unpair', {});
  old?.close(1000, 'unpaired');
  await setPairing(null);
  setStatus('unpaired');
}

async function handleRequest(conn, method, params) {
  if (bridge.conn !== conn || !conn.open) throw new Error('The browser connection has ended.');
  if (method !== 'tool') throw new Error(`Unknown request ${method}`);
  if (paused) {
    const err = new Error('The user paused agent control in the browser. Ask the user to resume it from the Trap in Chrome toolbar button.');
    err.code = 'PAUSED';
    throw err;
  }
  try {
    return await tools.run(params.session, params.name, params.args, { timeoutMs: params.timeoutMs });
  } finally {
    refreshBadge();
  }
}

/** Pauses or resumes every agent. Pausing clears indicators and pending site requests. */
async function setPausedState(on, { exceptTab } = {}) {
  paused = Boolean(on);
  if (paused) {
    sites.cancelPending();
    activity.hideAll({ except: exceptTab, paused: true });
  }
  await setPaused(paused);
  refreshBadge();
  return paused;
}

/** A session ended: hide its indicators and give its tabs back to the user. */
function endSession(id) {
  sites.cancelPending(id);
  activity.hideSession(id);
  for (const tabId of state.markClosed(id)) activity.hide(tabId);
}

/** Ends sessions missing from the hub's list for a while. */
function sweepEndedSessions() {
  const live = new Set(state.active.map((s) => s.id));
  for (const id of state.sweepMissing(live)) endSession(id);
}

function handleNote(name, data) {
  if (name === 'sessions') {
    state.setActive(data.list);
    const live = new Set(state.active.map((s) => s.id));
    for (const id of Object.keys(state.sessions)) {
      if (live.has(id)) continue;
      sites.cancelPending(id);
      activity.hideSession(id);
    }
    sweepEndedSessions();
  } else if (name === 'session_closed') {
    endSession(String(data?.id ?? ''));
  } else if (name === 'revoked') {
    detach();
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
  const win = await ext.windows.get(tab.windowId).catch(() => null);
  return {
    id: tab.id,
    title: tab.title,
    url: tab.url,
    web,
    origin: web ? originOf(tab.url) : null,
    display: web ? displayOrigin(originOf(tab.url)) : null,
    site: web ? await sites.status(tab.url) : 'unsupported',
    owner: owner ? state.displayLabel(owner) : null,
    shared: state.shared.includes(tab.id),
    private: Boolean(tab.incognito || win?.incognito),
    regular: (win?.type ?? 'normal') === 'normal',
    activity: activity.forTab(tab.id),
  };
}

async function popupState(tabId) {
  const pairing = await getPairing();
  const settings = await getSettings();
  const sessions = state.active.map((s) => ({
    id: s.id,
    label: state.displayLabel(s),
    tabs: state.sessions[s.id]?.tabIds.length ?? 0,
    activity: activity.forSession(s.id),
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
    access: { siteMode: settings.siteMode, tabScope: settings.tabScope, blocked: settings.blockedSites.length },
    notice: await getNotice(),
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
    // The Stop button of a page indicator; it sends this only for trusted clicks. Only this
    // extension's page agent can send it (no externally_connectable), so accept it from any
    // tab: stopping is always safe.
    if (!sender?.tab || sender.id !== ext.runtime.id) return false;
    await setPausedState(true, { exceptTab: sender.tab.id });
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
      return setPausedState(message.paused);
    case 'notice_dismiss':
      await setNotice(null);
      return true;
    case 'share_tab': {
      if (!message.share) {
        if (state.shared.includes(message.tabId)) {
          state.share(message.tabId, false);
          activity.hide(message.tabId);
        }
        return tabSummary(message.tabId);
      }
      const settings = await getSettings();
      const tab = await ext.tabs.get(message.tabId);
      const win = await ext.windows.get(tab.windowId).catch(() => null);
      if (!isRegularTab(tab, win)) throw new Error('Only regular, non-private tabs can be shared.');
      const origin = originOf(tab.url);
      if (!origin) throw new Error('Only web pages can be shared.');
      if (message.origin != null && message.origin !== origin) throw new Error('The site changed. Check the current tab before sharing it.');
      const decision = siteDecision(tab.url, settings, state.grants);
      if (decision !== 'allowed' && decision !== 'ask') throw new Error('Blocked sites cannot be shared.');
      if (state.ownerOf(tab.id)) throw new Error('This tab already belongs to an agent.');
      state.share(tab.id, true);
      state.grant(origin);
      sites.refreshPending(settings);
      return tabSummary(tab.id);
    }
    case 'release_tab': {
      const owner = state.ownerOf(message.tabId);
      state.removeTab(message.tabId);
      state.badge(message.tabId, false);
      activity.hide(message.tabId);
      if (owner && hasTabGroups) await ext.tabs.ungroup(message.tabId).catch(() => {});
      return tabSummary(message.tabId);
    }
    case 'set_site': {
      const origin = originOf(message.url);
      if (!origin) throw new Error('Only http(s) sites can be configured.');
      await sites.setSiteStatus(origin, message.status);
      if (message.status === 'blocked') activity.hideAll();
      return tabSummary(message.tabId);
    }
    case 'settings_get':
      return { settings: await getSettings(), grants: state.grants, paired: Boolean(await getPairing()), status: bridge.status, version: VERSION, label: (await browserInfo()).label };
    case 'settings_set': {
      let before;
      const next = await updateSettings((settings) => {
        before = settings;
        return message.settings ?? {};
      });
      // A prompt describes which tabs a grant covers. Don't accept stale consent.
      if (next.tabScope !== before.tabScope) sites.cancelPending();
      else sites.refreshPending(next);
      if ((before.tabScope === 'all' && next.tabScope !== 'all') || (before.siteMode === 'all' && next.siteMode !== 'all') || message.settings?.blockedSites) {
        activity.hideAll(); // access narrowed: indicators on tabs now out of scope go away
      }
      if (next.port !== before.port) {
        const old = bridge.conn;
        detach();
        old?.close(1000, 'port changed');
        ensureConnected();
      } else if (next.label !== before.label && bridge.conn?.open) {
        bridge.conn.note('info', await browserInfo());
      }
      return next;
    }
    case 'site_add':
    case 'site_remove': {
      const add = type === 'site_add';
      const pattern = add ? normalizeSitePattern(message.pattern) : message.pattern;
      if (!pattern) throw new Error('Enter a site such as example.com or https://example.com.');
      const key = message.list === 'blocked' ? 'blockedSites' : 'allowedSites';
      const next = await updateSettings((settings) => ({
        [key]: add ? [...settings[key], pattern] : settings[key].filter((p) => p !== pattern),
      }));
      sites.refreshPending(next);
      const narrowed = add ? key === 'blockedSites' : next.siteMode === 'ask' && key === 'allowedSites';
      if (narrowed) activity.hideAll();
      return next;
    }
    case 'grants_clear':
      for (const origin of [...state.grants]) state.revokeGrant(origin);
      return true;
    case 'prompt_get': {
      const { tabScope } = await getSettings();
      const request = sites.describe(message.id);
      if (request) request.tabScope = tabScope;
      return request;
    }
    case 'prompt_answer':
      return sites.answer(message.id, message.decision);
    default:
      throw new Error(`Unknown message ${type}`);
  }
}
