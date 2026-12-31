import { action, ext, hasTabGroups, ToolError } from '../lib/ext.js';
import { cleanLabel, shortSessionId } from '../lib/policy.js';
import { sessionStore } from './store.js';

const KEY = 'agentState';
/** How long a session may be missing from the hub's list before it counts as ended. */
export const MISSING_GRACE_MS = 60_000;

/**
 * Which tabs each agent session may use. Survives service-worker restarts through
 * storage.session and is cleared when the browser closes.
 */
export class AgentState {
  constructor() {
    this.sessions = Object.create(null); // id -> { id, label, tabIds, currentTabId, groupId, windowId, closed }
    this.shared = []; // tab ids shared by the user with every session
    this.grants = []; // origins allowed until the browser closes
    this.active = []; // sessions currently connected to the hub: [{ id, label }]
    this.saveTimer = null;
  }

  async load() {
    const saved = await sessionStore.get(KEY);
    if (saved) {
      this.sessions = Object.assign(Object.create(null), saved.sessions);
      this.shared = saved.shared ?? [];
      this.grants = saved.grants ?? [];
    }
    // Drop tabs that no longer exist, and give tabs of sessions that ended back to the user.
    const open = new Set((await ext.tabs.query({})).map((t) => t.id));
    for (const s of Object.values(this.sessions)) {
      s.tabIds = s.tabIds.filter((id) => open.has(id));
      if (!open.has(s.currentTabId)) s.currentTabId = s.tabIds.at(-1) ?? null;
      if (s.closed) {
        this.#release(s);
        delete this.sessions[s.id];
      }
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
      this.#retitleAll();
    }
    s.closed = false;
    return s;
  }

  scopeOf(sessionId, tabId) {
    if (this.sessions[sessionId]?.tabIds.includes(tabId)) return 'agent';
    if (this.shared.includes(tabId)) return 'shared';
    return null;
  }

  /** The live session that opened a tab. Tabs of ended sessions belong to the user again. */
  ownerOf(tabId) {
    return Object.values(this.sessions).find((s) => !s.closed && s.tabIds.includes(tabId)) ?? null;
  }

  /**
   * The session's app name, with a short id when another session has the same name
   * ("Claude Code · k3f9"). `s` is a session record or { id, label }.
   */
  displayLabel(s) {
    if (!s) return 'AI agent';
    const label = s.label || 'AI agent';
    const others = [...this.active, ...Object.values(this.sessions).filter((x) => !x.closed && x.tabIds.length)];
    const namesake = others.some((o) => o.id !== s.id && (o.label || 'AI agent') === label);
    return namesake ? `${label} · ${shortSessionId(s.id)}` : label;
  }

  addTab(session, tabId, { makeCurrent = true } = {}) {
    // A session can end while the browser is still opening its tab.
    if (session.closed) throw new ToolError('This agent session has ended.');
    // A tab belongs to one session only.
    for (const other of Object.values(this.sessions)) {
      if (other === session || !other.tabIds.includes(tabId)) continue;
      other.tabIds = other.tabIds.filter((id) => id !== tabId);
      if (other.currentTabId === tabId) other.currentTabId = other.tabIds.at(-1) ?? null;
    }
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
      if (this.sessions[s.id] && this.sessions[s.id].label !== s.label) this.sessions[s.id].label = s.label;
    }
    this.#retitleAll();
  }

  /**
   * The session ended (its MCP server process exited): its tabs go back to the user. They stay
   * open, keep their "· done" group, and are never closed by another session without force.
   * Returns the released tab ids.
   */
  markClosed(sessionId) {
    this.active = this.active.filter((entry) => entry.id !== sessionId);
    const s = this.sessions[sessionId];
    if (!s) return [];
    s.closed = true;
    this.#retitle(s);
    const released = this.#release(s);
    delete this.sessions[sessionId];
    this.save();
    this.#retitleAll();
    return released;
  }

  /**
   * Returns ids missing from the hub's list for at least `graceMs`. A session
   * without tabs may still have a pending request to open its first site.
   */
  sweepMissing(liveIds, now = Date.now(), graceMs = MISSING_GRACE_MS) {
    const ended = [];
    let changed = false;
    for (const s of Object.values(this.sessions)) {
      if (liveIds.has(s.id)) {
        if (s.missingSince != null) {
          delete s.missingSince;
          changed = true;
        }
        continue;
      }
      if (s.missingSince == null) {
        s.missingSince = now;
        changed = true;
      }
      if (now - s.missingSince >= graceMs) ended.push(s.id);
    }
    if (changed) this.save();
    return ended;
  }

  #release(s) {
    const ids = s.tabIds;
    s.tabIds = [];
    s.currentTabId = null;
    for (const id of ids) if (!this.shared.includes(id)) this.badge(id, false);
    return ids;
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
    const label = this.displayLabel(s);
    return s.closed ? `${label} · done` : label;
  }

  #retitle(s) {
    if (!hasTabGroups || s.groupId == null) return;
    const title = this.groupTitle(s);
    if (s.shownTitle === title) return;
    s.shownTitle = title;
    ext.tabGroups.update(s.groupId, { title }).catch(() => {});
  }

  #retitleAll() {
    for (const s of Object.values(this.sessions)) this.#retitle(s);
  }
}
