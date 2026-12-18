import { action, ext, hasTabGroups } from '../lib/ext.js';
import { cleanLabel } from '../lib/policy.js';
import { sessionStore } from './store.js';

const KEY = 'agentState';

/**
 * Which tabs each agent session may use. Survives service-worker restarts through
 * storage.session and is cleared when the browser closes.
 */
export class AgentState {
  constructor() {
    this.sessions = {}; // id -> { id, label, tabIds, currentTabId, groupId, windowId, closed }
    this.shared = []; // tab ids shared by the user with every session
    this.grants = []; // origins allowed until the browser closes
    this.active = []; // sessions currently connected to the hub: [{ id, label }]
    this.saveTimer = null;
  }

  async load() {
    const saved = await sessionStore.get(KEY);
    if (saved) {
      this.sessions = saved.sessions ?? {};
      this.shared = saved.shared ?? [];
      this.grants = saved.grants ?? [];
    }
    // Drop tabs that no longer exist.
    const open = new Set((await ext.tabs.query({})).map((t) => t.id));
    for (const s of Object.values(this.sessions)) {
      s.tabIds = s.tabIds.filter((id) => open.has(id));
      if (!open.has(s.currentTabId)) s.currentTabId = s.tabIds.at(-1) ?? null;
    }
    this.shared = this.shared.filter((id) => open.has(id));
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      sessionStore.set(KEY, { sessions: this.sessions, shared: this.shared, grants: this.grants }).catch(() => {});
    }, 50);
  }

  session(info) {
    const id = String(info?.id ?? 'default');
    let s = this.sessions[id];
    if (!s) {
      s = { id, label: 'AI agent', tabIds: [], currentTabId: null, groupId: null, windowId: null, closed: false };
      this.sessions[id] = s;
    }
    const label = cleanLabel(info?.label, 48);
    if (label && label !== s.label) {
      s.label = label;
      this.#retitle(s);
    }
    s.closed = false;
    return s;
  }

  scopeOf(sessionId, tabId) {
    if (this.sessions[sessionId]?.tabIds.includes(tabId)) return 'agent';
    if (this.shared.includes(tabId)) return 'shared';
    return null;
  }

  ownerOf(tabId) {
    return Object.values(this.sessions).find((s) => s.tabIds.includes(tabId)) ?? null;
  }

  addTab(session, tabId, { makeCurrent = true } = {}) {
    if (!session.tabIds.includes(tabId)) session.tabIds.push(tabId);
    if (makeCurrent) session.currentTabId = tabId;
    this.save();
    this.badge(tabId, true);
  }

  removeTab(tabId) {
    for (const s of Object.values(this.sessions)) {
      s.tabIds = s.tabIds.filter((id) => id !== tabId);
      if (s.currentTabId === tabId) s.currentTabId = s.tabIds.at(-1) ?? null;
    }
    this.shared = this.shared.filter((id) => id !== tabId);
    this.save();
  }

  share(tabId, on) {
    this.shared = this.shared.filter((id) => id !== tabId);
    if (on) this.shared.push(tabId);
    else {
      for (const s of Object.values(this.sessions)) {
        if (s.currentTabId === tabId && !s.tabIds.includes(tabId)) s.currentTabId = s.tabIds.at(-1) ?? null;
      }
    }
    this.save();
    this.badge(tabId, on);
  }

  grant(origin) {
    if (!this.grants.includes(origin)) this.grants.push(origin);
    this.save();
  }

  revokeGrant(origin) {
    this.grants = this.grants.filter((o) => o !== origin);
    this.save();
  }

  setActive(list) {
    this.active = Array.isArray(list) ? list.map((s) => ({ id: String(s.id), label: cleanLabel(s.label, 48) || 'AI agent' })) : [];
    for (const s of this.active) {
      if (this.sessions[s.id] && this.sessions[s.id].label !== s.label) {
        this.sessions[s.id].label = s.label;
        this.#retitle(this.sessions[s.id]);
      }
    }
  }

  markClosed(sessionId) {
    const s = this.sessions[sessionId];
    if (!s) return;
    s.closed = true;
    this.save();
    this.#retitle(s);
  }

  badge(tabId, on) {
    try {
      action.setBadgeText({ tabId, text: on ? 'AI' : '' }).catch?.(() => {});
      if (on) action.setBadgeBackgroundColor({ tabId, color: '#E8476A' }).catch?.(() => {});
    } catch {
      /* tab may be gone */
    }
  }

  groupTitle(s) {
    return s.closed ? `${s.label} · done` : s.label;
  }

  #retitle(s) {
    if (!hasTabGroups || s.groupId == null) return;
    ext.tabGroups.update(s.groupId, { title: this.groupTitle(s) }).catch(() => {});
  }
}
