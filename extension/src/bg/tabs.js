import { ext, hasTabGroups, sleep, ToolError, withTimeout } from '../lib/ext.js';
import { displayOrigin, originOf } from '../lib/policy.js';

/**
 * Waits for a navigation started after this call to finish loading.
 * Resolves { timedOut } and also handles same-document (hash) navigations.
 */
export function waitForNavigation(tabId, { timeoutMs = 25_000 } = {}) {
  let cleanup;
  const promise = new Promise((resolve) => {
    let loading = false;
    let quietTimer = null;
    const done = (timedOut) => {
      cleanup();
      resolve({ timedOut });
    };
    const onUpdated = (id, info) => {
      if (id !== tabId) return;
      if (info.status === 'loading') {
        loading = true;
        clearTimeout(quietTimer);
      }
      if (info.status === 'complete' && loading) done(false);
      if (info.url && !loading && !info.status) {
        clearTimeout(quietTimer);
        quietTimer = setTimeout(() => !loading && done(false), 600);
      }
    };
    const onRemoved = (id) => id === tabId && done(false);
    const timer = setTimeout(() => done(true), timeoutMs);
    cleanup = () => {
      clearTimeout(timer);
      clearTimeout(quietTimer);
      ext.tabs.onUpdated.removeListener(onUpdated);
      ext.tabs.onRemoved.removeListener(onRemoved);
    };
    ext.tabs.onUpdated.addListener(onUpdated);
    ext.tabs.onRemoved.addListener(onRemoved);
  });
  return { promise, cancel: () => cleanup?.() };
}

/**
 * Waits until a tab finishes loading, whether or not loading already started.
 * With `expectWeb`, an initial about:blank does not count as loaded.
 */
export function waitForComplete(tabId, timeoutMs = 25_000, { expectWeb = false } = {}) {
  return new Promise((resolve) => {
    let finished = false;
    let poll = null;
    const loaded = (tab) => tab.status === 'complete' && (!expectWeb || (tab.url && tab.url !== 'about:blank'));
    const finish = (timedOut) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearInterval(poll);
      ext.tabs.onUpdated.removeListener(onUpdated);
      ext.tabs.onRemoved.removeListener(onRemoved);
      resolve({ timedOut });
    };
    const onUpdated = (id, info, tab) => {
      if (id === tabId && info.status === 'complete' && (!tab || loaded(tab))) finish(false);
    };
    const onRemoved = (id) => id === tabId && finish(false);
    const timer = setTimeout(() => finish(true), timeoutMs);
    ext.tabs.onUpdated.addListener(onUpdated);
    ext.tabs.onRemoved.addListener(onRemoved);
    const check = async () => {
      const tab = await ext.tabs.get(tabId).catch(() => null);
      if (!tab || loaded(tab)) finish(false);
    };
    check();
    poll = setInterval(check, 250);
  });
}

/**
 * Watches a tab while an action runs: did it start loading, change URL or open tabs?
 * Call settle() after the action to wait for any navigation it caused.
 */
export function watchActivity(tabId) {
  const seen = { loading: false, complete: false, urlChanged: false, newTabs: [] };
  let markLoading;
  const loadingStarted = new Promise((resolve) => {
    markLoading = resolve;
  });
  const onUpdated = (id, info) => {
    if (id !== tabId) return;
    if (info.status === 'loading') {
      seen.loading = true;
      markLoading();
    }
    if (info.status === 'complete' && seen.loading) seen.complete = true;
    if (info.url) seen.urlChanged = true;
  };
  const onCreated = (tab) => {
    if (tab.openerTabId === tabId) seen.newTabs.push(tab.id);
  };
  ext.tabs.onUpdated.addListener(onUpdated);
  ext.tabs.onCreated.addListener(onCreated);
  const stop = () => {
    ext.tabs.onUpdated.removeListener(onUpdated);
    ext.tabs.onCreated.removeListener(onCreated);
  };
  return {
    seen,
    stop,
    loadingStarted,
    async settle(quietMs = 350, maxMs = 20_000) {
      await sleep(quietMs);
      if (seen.loading && !seen.complete) {
        const end = Date.now() + maxMs;
        while (!seen.complete && Date.now() < end) {
          await sleep(100);
          const t = await ext.tabs.get(tabId).catch(() => null);
          if (!t) break;
          if (t.status === 'complete') seen.complete = true;
        }
      }
      stop();
      return seen;
    },
  };
}

/** Adds a tab to the session's tab group (Chromium and Firefox with tab group support). */
export async function groupTab(state, session, tabId) {
  if (!hasTabGroups) return;
  try {
    const tab = await ext.tabs.get(tabId);
    if (session.groupId != null) {
      try {
        const group = await ext.tabGroups.get(session.groupId);
        if (group.windowId === tab.windowId) {
          await ext.tabs.group({ groupId: session.groupId, tabIds: [tabId] });
          return;
        }
      } catch {
        session.groupId = null;
      }
    }
    const groupId = await ext.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
    session.shownTitle = state.groupTitle(session);
    await ext.tabGroups.update(groupId, { title: session.shownTitle, color: 'orange', collapsed: false });
    session.groupId = groupId;
    state.save();
  } catch {
    // Grouping is cosmetic; ignore failures (for example in popup windows).
  }
}

async function targetWindow(state, session, placement) {
  if (placement === 'window') {
    if (session.windowId != null) {
      const win = await ext.windows.get(session.windowId).catch(() => null);
      if (win && !win.incognito && win.type === 'normal') return win.id;
    }
    return null;
  }
  const win = await ext.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  if (win && !win.incognito && win.type === 'normal') return win.id;
  const all = await ext.windows.getAll({ windowTypes: ['normal'] });
  return all.find((w) => !w.incognito)?.id ?? null;
}

/**
 * Agent tabs being created right now. Some browsers (Opera) give a tab created by an extension
 * the active tab as its opener; tabs.onCreated waits for these so it does not hand the new tab
 * to the session that owns the opener.
 */
const creating = new Set();

/** Resolves when every agent tab being created has been given to its session. */
export function agentTabsCreated() {
  return Promise.all([...creating]);
}

/** Opens a tab owned by the session and makes it current. */
export async function openAgentTab(state, session, url, { background = false, placement = 'current', openerTabId } = {}) {
  let done;
  const registered = new Promise((resolve) => {
    done = resolve;
  });
  creating.add(registered);
  let tab;
  try {
    const windowId = await targetWindow(state, session, placement);
    if (windowId == null) {
      const win = await ext.windows.create({ url, focused: !background, type: 'normal' });
      tab = win.tabs?.[0] ?? (await ext.tabs.query({ windowId: win.id }))[0];
      if (placement === 'window') {
        session.windowId = win.id;
      }
    } else {
      const props = { windowId, url, active: !background };
      if (openerTabId != null) props.openerTabId = openerTabId;
      tab = await ext.tabs.create(props);
    }
    state.addTab(session, tab.id);
  } finally {
    creating.delete(registered);
    done();
  }
  await groupTab(state, session, tab.id);
  return tab;
}

/**
 * One line of tabs_list. `scope` is 'agent', 'shared' or 'user'. `site` is the site decision:
 * tabs on blocked sites show no title or URL, and tabs on sites that still need the user's
 * approval show only the site.
 */
export function tabLine(tab, { current, scope, site = 'allowed', windowLabel = '' } = {}) {
  const tags = [];
  if (scope === 'shared') tags.push('shared by the user');
  else if (scope === 'user') tags.push("the user's tab");
  if (tab.active) tags.push('in front');
  if (windowLabel) tags.push(windowLabel);
  const tag = tags.length ? ` (${tags.join(', ')})` : '';
  const head = `${current ? '*' : ' '} [${tab.id}]`;
  if (site === 'blocked') return `${head} Blocked by the user; not available${tag}`;
  if (site === 'builtin-blocked') return `${head} Browser store page; extensions cannot use it${tag}`;
  if (site === 'ask') return `${head} ${displayOrigin(originOf(tab.url))} — needs the user's approval before use${tag}`;
  const title = (tab.title || '(untitled)').slice(0, 80);
  return `${head} ${title} — ${tab.url || tab.pendingUrl || 'about:blank'}${tag}`;
}

/** Tab details for the server, which adds them below results once per tab or URL change. */
export function tabMeta(tab) {
  return { id: tab.id, title: String(tab.title || '').slice(0, 200), url: tab.url || tab.pendingUrl || '' };
}

/**
 * True when a title is not the page's own yet: empty, "Loading…" or "Untitled", or just the
 * URL or host that browsers show before a page sets its title.
 */
export function titleLooksUnready(title, url) {
  const t = String(title ?? '').trim();
  if (!t) return true;
  if (/^(loading|untitled|new tab)(\s*(…|\.\.\.))?$/i.test(t)) return true;
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const bare = (s) => s.replace(/^https?:\/\//i, '').replace(/\/$/, '').toLowerCase();
  const title2 = bare(t);
  return title2 === bare(u.href) || title2 === u.host.toLowerCase() || title2 === bare(`${u.host}${u.pathname}`);
}

/** Gives a page that just loaded a moment to set its real title (single-page apps set it late). */
export async function settleTitle(tabId, capMs = 1500) {
  let tab = await ext.tabs.get(tabId).catch(() => null);
  const end = Date.now() + capMs;
  while (tab && titleLooksUnready(tab.title, tab.url) && Date.now() < end) {
    await sleep(100);
    tab = await ext.tabs.get(tabId).catch(() => null);
  }
  return tab;
}

export async function getTab(tabId) {
  const tab = await ext.tabs.get(tabId).catch(() => null);
  if (!tab) throw new ToolError(`Tab ${tabId} no longer exists. Call tabs_list.`);
  return tab;
}

export { withTimeout };
