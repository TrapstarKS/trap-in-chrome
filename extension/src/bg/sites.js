import { ext, ToolError } from '../lib/ext.js';
import { displayOrigin, originOf, siteDecision, siteStatus } from '../lib/policy.js';
import { getSettings, updateSettings } from './store.js';

const PROMPT_TIMEOUT_MS = 60_000;
const DENY_MEMORY_MS = 30_000;

/** Site consent: asks the user before an agent uses a new origin. */
export class SiteAccess {
  constructor(state, isPaused = () => false) {
    this.state = state;
    this.isPaused = isPaused;
    this.revision = 0;
    this.pending = new Map(); // id -> request
    this.byOrigin = new Map(); // origin -> request
    this.denied = new Map(); // origin -> expiry time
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
    const revision = this.revision;
    const cancelled = () => session.closed || this.isPaused() || revision !== this.revision;
    const origin = originOf(url);
    const decision = await this.decision(url);
    if (cancelled()) throw new ToolError('The site access request was cancelled.');
    if (decision === 'allowed') return;
    if (decision === 'unsupported') throw new ToolError(`Only http and https pages can be used (got ${url || 'an empty page'}).`);
    if (decision === 'builtin-blocked') throw new ToolError(`${displayOrigin(origin)} is a browser store page; browsers do not allow extensions to use it.`);
    if (decision === 'blocked') throw new ToolError(`The user blocked ${displayOrigin(origin)} in Trap in Chrome settings. Do not try to work around this.`);
    const deniedUntil = this.denied.get(origin);
    if (deniedUntil && deniedUntil > Date.now()) {
      throw new ToolError(`The user denied access to ${displayOrigin(origin)}. Ask the user before trying this site again.`);
    }
    const req = this.byOrigin.get(origin) ?? this.#prompt(session, origin, url);
    const answer = await req.answer;
    if (answer === 'cancel' || cancelled()) throw new ToolError('The site access request was cancelled.');
    if (answer instanceof Error) throw new ToolError(answer.message);
    if (answer === 'deny' || answer === 'timeout') {
      throw new ToolError(
        answer === 'timeout'
          ? `The user did not answer the access request for ${displayOrigin(origin)} within ${PROMPT_TIMEOUT_MS / 1000} s. Ask them to approve it in the browser, then retry.`
          : `The user denied access to ${displayOrigin(origin)}. Ask the user before trying this site again.`,
      );
    }
    // A rule can change while the user is answering, or while an edit is being saved.
    const current = await this.decision(url);
    if (cancelled()) throw new ToolError('The site access request was cancelled.');
    if (current !== 'allowed') throw new ToolError('Access to this site is no longer allowed.');
  }

  #prompt(session, origin, url) {
    // An old prompt window can survive a background worker restart.
    const id = crypto.randomUUID();
    const req = { id, origin, url, session, sessionLabel: this.state.displayLabel(session), windowId: null, expiresAt: Date.now() + PROMPT_TIMEOUT_MS };
    req.answer = new Promise((resolve) => {
      req.resolve = resolve;
    });
    this.pending.set(id, req);
    this.byOrigin.set(origin, req);
    req.timer = setTimeout(() => this.#settle(req, 'timeout'), PROMPT_TIMEOUT_MS);
    // Cancellation must work even if the browser hasn't finished opening the window.
    this.#openWindow(req);
    return req;
  }

  async #openWindow(req) {
    try {
      const page = ext.runtime.getURL(`ui/prompt.html?id=${encodeURIComponent(req.id)}`);
      const win = await ext.windows.create({ url: page, type: 'popup', width: 440, height: 420, focused: true });
      req.windowId = win.id;
      if (!this.pending.has(req.id)) ext.windows.remove(win.id).catch(() => {});
    } catch (err) {
      this.#settle(req, new ToolError(`Could not ask the user for site access: ${err.message}`));
    }
  }

  #settle(req, answer) {
    if (!this.pending.has(req.id)) return;
    this.pending.delete(req.id);
    this.byOrigin.delete(req.origin);
    if (answer === 'deny') {
      const now = Date.now();
      for (const [origin, until] of this.denied) if (until <= now) this.denied.delete(origin);
      this.denied.set(req.origin, now + DENY_MEMORY_MS);
    }
    clearTimeout(req.timer);
    if (req.windowId != null) ext.windows.remove(req.windowId).catch(() => {});
    req.resolve(answer);
  }

  #active(req) {
    if (!req || !this.pending.has(req.id)) return false;
    if (req.session.closed || this.isPaused()) {
      this.#settle(req, 'cancel');
      return false;
    }
    if (Date.now() < req.expiresAt) return true;
    this.#settle(req, 'timeout');
    return false;
  }

  /** Called by the prompt page. */
  describe(id) {
    const req = this.pending.get(id);
    if (!this.#active(req)) return null;
    return { id, origin: req.origin, display: displayOrigin(req.origin), url: req.url, sessionLabel: req.sessionLabel, expiresAt: req.expiresAt };
  }

  async answer(id, decision) {
    const req = this.pending.get(id);
    if (!this.#active(req) || req.answering) return false;
    req.answering = true;
    try {
      if (decision === 'always') {
        await updateSettings((settings) => {
          this.refreshPending(settings);
          if (!this.#active(req)) return null;
          return { allowedSites: [...settings.allowedSites, req.origin] };
        }, { stillValid: () => this.#active(req) });
      } else if (decision === 'session') {
        this.refreshPending(await getSettings());
        if (!this.#active(req)) return false;
        this.state.grant(req.origin);
      }
    } catch (err) {
      // Keep the prompt open if saving failed (for example, a full allow list).
      // The user can still allow until restart or deny the request.
      req.answering = false;
      throw err;
    }
    if (!this.#active(req)) return false;
    this.denied.delete(req.origin);
    this.#settle(req, decision === 'always' || decision === 'session' ? 'allow' : 'deny');
    return true;
  }

  pendingList() {
    return [...this.pending.values()].filter((r) => this.#active(r)).map((r) => ({ id: r.id, display: displayOrigin(r.origin), sessionLabel: r.sessionLabel }));
  }

  cancelPending(sessionId) {
    if (sessionId == null) this.revision++;
    for (const req of this.pending.values()) {
      if (sessionId == null || req.session.id === sessionId) this.#settle(req, 'cancel');
    }
  }

  /** A new rule or a choice in the popup can resolve a request already on screen. */
  refreshPending(settings) {
    for (const req of this.pending.values()) {
      if (siteDecision(req.url, settings, this.state.grants) !== 'ask') this.#settle(req, 'changed');
    }
  }

  /** Sets the user's choice for a site from the popup or settings. */
  async setSiteStatus(origin, status) {
    const settings = await updateSettings((current) => {
      const allowed = current.allowedSites.filter((p) => p !== origin);
      const blocked = current.blockedSites.filter((p) => p !== origin);
      if (status === 'allowed' || status === 'always') allowed.push(origin);
      if (status === 'blocked') blocked.push(origin);
      return { allowedSites: allowed, blockedSites: blocked };
    });
    this.state.revokeGrant(origin);
    if (status === 'session') this.state.grant(origin);
    this.denied.delete(origin);
    this.refreshPending(settings);
  }
}
