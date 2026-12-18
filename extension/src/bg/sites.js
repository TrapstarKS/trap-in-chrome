import { ext, ToolError } from '../lib/ext.js';
import { displayOrigin, originOf, siteDecision, siteStatus } from '../lib/policy.js';
import { getSettings, updateSettings } from './store.js';

const PROMPT_TIMEOUT_MS = 60_000;
const DENY_MEMORY_MS = 30_000;

/** Site consent: asks the user before an agent uses a new origin. */
export class SiteAccess {
  constructor(state) {
    this.state = state;
    this.pending = new Map(); // id -> request
    this.byOrigin = new Map(); // origin -> promise
    this.denied = new Map(); // origin -> expiry time
    this.seq = 0;
    ext.windows.onRemoved.addListener((windowId) => {
      for (const req of this.pending.values()) {
        if (req.windowId === windowId) this.#settle(req, 'deny');
      }
    });
  }

  async decision(url) {
    const settings = await getSettings();
    return siteDecision(url, settings, this.state.grants);
  }

  async status(url) {
    const settings = await getSettings();
    return siteStatus(url, settings, this.state.grants);
  }

  /** Resolves when the agent may use `url`; throws a ToolError otherwise. */
  async ensureAllowed(session, url) {
    const origin = originOf(url);
    const decision = await this.decision(url);
    if (decision === 'allowed') return;
    if (decision === 'unsupported') throw new ToolError(`Only http and https pages can be used (got ${url || 'an empty page'}).`);
    if (decision === 'builtin-blocked') throw new ToolError(`${displayOrigin(origin)} is a browser store page; browsers do not allow extensions to use it.`);
    if (decision === 'blocked') throw new ToolError(`The user blocked ${displayOrigin(origin)} in Trap in Chrome settings. Do not try to work around this.`);
    const deniedUntil = this.denied.get(origin);
    if (deniedUntil && deniedUntil > Date.now()) {
      throw new ToolError(`The user denied access to ${displayOrigin(origin)}. Ask the user before trying this site again.`);
    }
    let promise = this.byOrigin.get(origin);
    if (!promise) {
      promise = this.#prompt(session, origin, url).finally(() => this.byOrigin.delete(origin));
      this.byOrigin.set(origin, promise);
    }
    const answer = await promise;
    if (answer === 'deny' || answer === 'timeout') {
      if (answer === 'deny') this.denied.set(origin, Date.now() + DENY_MEMORY_MS);
      throw new ToolError(
        answer === 'timeout'
          ? `The user did not answer the access request for ${displayOrigin(origin)} within ${PROMPT_TIMEOUT_MS / 1000} s. Ask them to approve it in the browser, then retry.`
          : `The user denied access to ${displayOrigin(origin)}. Ask the user before trying this site again.`,
      );
    }
  }

  async #prompt(session, origin, url) {
    const id = `r${++this.seq}`;
    const req = { id, origin, url, sessionLabel: session.label, windowId: null, createdAt: Date.now(), expiresAt: Date.now() + PROMPT_TIMEOUT_MS };
    const answer = new Promise((resolve) => {
      req.resolve = resolve;
    });
    this.pending.set(id, req);
    req.timer = setTimeout(() => this.#settle(req, 'timeout'), PROMPT_TIMEOUT_MS);
    try {
      const page = ext.runtime.getURL(`ui/prompt.html?id=${encodeURIComponent(id)}`);
      const win = await ext.windows.create({ url: page, type: 'popup', width: 440, height: 420, focused: true });
      req.windowId = win.id;
      if (!this.pending.has(id)) ext.windows.remove(win.id).catch(() => {});
    } catch (err) {
      this.#settle(req, 'deny');
      throw new ToolError(`Could not ask the user for site access: ${err.message}`);
    }
    return answer;
  }

  #settle(req, answer) {
    if (!this.pending.has(req.id)) return;
    this.pending.delete(req.id);
    clearTimeout(req.timer);
    if (req.windowId != null && answer !== 'deny-by-close') ext.windows.remove(req.windowId).catch(() => {});
    req.resolve(answer);
  }

  /** Called by the prompt page. */
  describe(id) {
    const req = this.pending.get(id);
    if (!req) return null;
    return { id, origin: req.origin, display: displayOrigin(req.origin), url: req.url, sessionLabel: req.sessionLabel, expiresAt: req.expiresAt };
  }

  async answer(id, decision) {
    const req = this.pending.get(id);
    if (!req) return false;
    if (decision === 'always') {
      const settings = await getSettings();
      await updateSettings({ allowedSites: [...settings.allowedSites, req.origin], blockedSites: settings.blockedSites });
    } else if (decision === 'session') {
      this.state.grant(req.origin);
    }
    this.denied.delete(req.origin);
    this.#settle(req, decision === 'always' || decision === 'session' ? 'allow' : 'deny');
    return true;
  }

  pendingList() {
    return [...this.pending.values()].map((r) => ({ id: r.id, display: displayOrigin(r.origin), sessionLabel: r.sessionLabel }));
  }

  cancelPending() {
    for (const request of this.pending.values()) this.#settle(request, 'deny');
  }

  /** Sets the user's choice for a site from the popup or settings. */
  async setSiteStatus(origin, status) {
    const settings = await getSettings();
    const allowed = settings.allowedSites.filter((p) => p !== origin);
    const blocked = settings.blockedSites.filter((p) => p !== origin);
    this.state.revokeGrant(origin);
    if (status === 'session') this.state.grant(origin);
    if (status === 'allowed' || status === 'always') allowed.push(origin);
    if (status === 'blocked') blocked.push(origin);
    if (status === 'blocked') this.denied.delete(origin);
    await updateSettings({ allowedSites: allowed, blockedSites: blocked });
  }
}
