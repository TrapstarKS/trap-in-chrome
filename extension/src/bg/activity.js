import { ext } from '../lib/ext.js';
import { isWebUrl, originOf } from '../lib/policy.js';

/** How long the indicator stays after an agent's last tool call. */
export const IDLE_HIDE_MS = 20_000;
/** Longest a busy indicator may stay without a new update (the page hides it on its own). */
export const BUSY_TTL_MS = 30_000;
export const IDLE_TEXT = 'Waiting for the next step';

/**
 * Tracks the tab each agent session is working in and drives the on-page indicator and
 * per-tab badge. One tab per session shows the indicator: the tab the tool used last.
 *
 * `show(tab, update)` sends an update to the page agent, injecting it if needed.
 * `hide(tabId, origin)` removes the indicator if the tab still shows that origin; it never injects.
 */
export class Activity {
  constructor({ state, sites, show, hide, isPaused = () => false }) {
    this.state = state;
    this.sites = sites;
    this.showInPage = show;
    this.hideInPage = hide;
    this.isPaused = isPaused;
    this.tabs = new Map(); // tabId -> { sessionId, client, text, busy, timer }
  }

  /** Activity on a tab, for the popup: { client, text, busy } or null. */
  forTab(tabId) {
    const e = this.tabs.get(tabId);
    return e ? { client: e.client, text: e.busy > 0 ? e.text : IDLE_TEXT, busy: e.busy > 0 } : null;
  }

  /** Where a session is working: { tabId, text, busy } or null. */
  forSession(sessionId) {
    for (const [tabId, e] of this.tabs) {
      if (e.sessionId === sessionId) return { tabId, text: e.busy > 0 ? e.text : IDLE_TEXT, busy: e.busy > 0 };
    }
    return null;
  }

  shownTabs() {
    return [...this.tabs.keys()];
  }

  /**
   * A tool starts acting on `tab`. With `show`, the indicator is updated right away; page
   * commands carry the update themselves, so they pass show = false.
   */
  async begin(session, tab, text, { show = false } = {}) {
    // A session works in one tab at a time: the indicator leaves the tab it used before.
    for (const [id, e] of [...this.tabs]) {
      if (id !== tab.id && e.sessionId === session.id && e.busy === 0) this.hide(id);
    }
    let e = this.tabs.get(tab.id);
    if (!e) {
      e = { busy: 0, timer: null };
      this.tabs.set(tab.id, e);
    }
    clearTimeout(e.timer);
    e.timer = null;
    Object.assign(e, { sessionId: session.id, client: session.label, text });
    if (isWebUrl(tab.url)) e.origin = originOf(tab.url);
    e.busy += 1;
    this.state.badge(tab.id, true);
    if (show && !this.isPaused()) {
      await this.showInPage(tab, { state: 'busy', client: session.label, action: text, ttlMs: BUSY_TTL_MS }).catch(() => {});
    }
  }

  /**
   * A tool call ended. `begun` are tabs passed to begin(), `touched` every tab it used.
   * The session's current tab keeps an idle indicator for IDLE_HIDE_MS; other tabs clear.
   */
  async finish(session, { begun = [], touched = [] }, currentTabId) {
    for (const id of begun) {
      const e = this.tabs.get(id);
      if (e) e.busy = Math.max(0, e.busy - 1);
    }
    const paused = this.isPaused();
    for (const id of touched) {
      const e = this.tabs.get(id);
      if ((paused || id !== currentTabId) && e && e.busy === 0) this.hide(id);
    }
    if (paused || currentTabId == null || !touched.includes(currentTabId)) return;
    let e = this.tabs.get(currentTabId);
    if (!e) {
      e = { busy: 0, timer: null, sessionId: session.id, client: session.label, text: '' };
      this.tabs.set(currentTabId, e);
    }
    if (e.busy > 0) return;
    for (const [id, other] of [...this.tabs]) {
      if (id !== currentTabId && other.sessionId === session.id && other.busy === 0) this.hide(id);
    }
    clearTimeout(e.timer);
    e.timer = setTimeout(() => this.hide(currentTabId), IDLE_HIDE_MS);
    this.state.badge(currentTabId, true);
    const tab = await ext.tabs.get(currentTabId).catch(() => null);
    if (!tab || !isWebUrl(tab.url) || tab.status === 'loading') return;
    // Only pages the agent may use get the page agent injected.
    if ((await this.sites.decision(tab.url)) !== 'allowed') return;
    if (!this.tabs.has(currentTabId) || this.tabs.get(currentTabId).busy > 0 || this.isPaused()) return;
    e.origin = originOf(tab.url);
    await this.showInPage(tab, { state: 'idle', client: e.client, action: IDLE_TEXT, ttlMs: IDLE_HIDE_MS }).catch(() => {});
  }

  hide(tabId, { paused = false } = {}) {
    const e = this.tabs.get(tabId);
    if (e) clearTimeout(e.timer);
    this.tabs.delete(tabId);
    if (!this.state.ownerOf(tabId) && !this.state.shared.includes(tabId)) this.state.badge(tabId, false);
    if (e?.origin) Promise.resolve(this.hideInPage(tabId, e.origin, { paused })).catch(() => {});
  }

  /** Hides every indicator. `paused` also aborts in-page waits. */
  hideAll({ except, paused = false } = {}) {
    for (const id of [...this.tabs.keys()]) if (id !== except) this.hide(id, { paused });
  }

  hideSession(sessionId) {
    for (const [id, e] of [...this.tabs]) if (e.sessionId === sessionId) this.hide(id);
  }

  /** The tab closed. */
  forget(tabId) {
    const e = this.tabs.get(tabId);
    if (e) clearTimeout(e.timer);
    this.tabs.delete(tabId);
  }
}
