import { ext, sleep, ToolError } from '../lib/ext.js';
import { activityText, displayOrigin, isRegularTab, isWebUrl, normalizeUrl, originOf, PolicyError, siteDecision } from '../lib/policy.js';
import { rowsToObjects, toCsv, toJson, uniqueColumns } from '../lib/table.js';
import { captureTab, forgetGeometry, toCssPoint } from './capture.js';
import { runInPage } from './page.js';
import { getSettings } from './store.js';
import { getTab, groupTab, openAgentTab, settleTitle, tabLine, tabMeta, waitForComplete, waitForNavigation, watchActivity } from './tabs.js';

const MAX_LISTED_TABS = 100;
/**
 * Total time extract_table may spend, all pages included. It stays below the server's wait for
 * one tool call (see server/src/tools.js timeoutFor), so pagination never runs on after the
 * server gave up.
 */
export const EXTRACT_BUDGET_MS = 150_000;
const EXTRACT_MAX_CHARS = 3_000_000;
const MAX_DOC_TAGS = 500;
const REF_TAG = /^\[?(?:ref=)?([a-z0-9]{4})\.e\d+\]?$/;

/** One-line summary of the access the user's settings give agents. */
export function accessSummary(settings) {
  const tabs = settings.tabScope === 'all' ? 'every regular tab in this browser' : 'only tabs you open and tabs the user shares';
  const sites = settings.siteMode === 'all' ? 'every website except sites the user blocked' : 'new sites need the user\'s approval';
  return `Access (set by the user): ${tabs}; ${sites}.`;
}

const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const clamp = (value, min, max, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback;
};

/** Implements every browser tool for one agent session. */
export function createTools({ state, sites, activity, isPaused = () => false }) {
  const docTags = new Map(); // page-load tag of refs -> tab id

  const url = (input) => {
    try {
      return normalizeUrl(input);
    } catch (err) {
      if (err instanceof PolicyError) throw new ToolError(err.message);
      throw err;
    }
  };

  async function windowOf(windowId) {
    const win = await ext.windows.get(windowId).catch(() => null);
    return win ? { type: win.type ?? 'normal', incognito: Boolean(win.incognito) } : null;
  }

  /**
   * How this session may use a tab: 'agent' (it opened the tab), 'shared' (the user shared it),
   * 'user' (a regular tab, with tab access set to all tabs) or null. Tabs another live agent
   * session opened stay with that session. `win` may be passed when already known.
   */
  async function scopeOf(session, tab, settings, win) {
    if (!isRegularTab(tab, win === undefined ? await windowOf(tab.windowId) : win)) return null;
    const direct = state.scopeOf(session.id, tab.id);
    if (direct) return direct;
    if (settings.tabScope !== 'all') return null;
    if (state.ownerOf(tab.id)) return null;
    return 'user';
  }

  // Tab management must respect the same exclusions as page tools, even with an explicit id.
  function checkTarget(tab, settings, scope) {
    if (scope === 'agent' && tab.url === 'about:blank') return;
    const decision = siteDecision(tab.url, settings, state.grants);
    if (decision === 'unsupported') throw new ToolError('Only http(s) pages can be used.');
    if (decision === 'blocked' || decision === 'builtin-blocked') throw new ToolError(`Tab ${tab.id} is blocked and cannot be used.`);
  }

  /** Explains why a tab is out of scope. */
  async function outOfScope(session, tab, settings) {
    const owner = state.ownerOf(tab.id);
    if (owner && owner.id !== session.id) return new ToolError(`Tab ${tab.id} belongs to another agent session (${state.displayLabel(owner)}). Use your own tabs; call tabs_list.`);
    if (settings.tabScope !== 'all') {
      return new ToolError(
        `Tab ${tab.id} is not available to this session: the user limited agents to tabs they open and tabs the user shares. Use tab_open, or ask the user to share the tab from the Trap in Chrome popup.`,
      );
    }
    if (tab.incognito) return new ToolError(`Tab ${tab.id} is in a private window. Agents cannot use private windows.`);
    return new ToolError(`Tab ${tab.id} is not in a regular browser window, so agents cannot use it. Call tabs_list.`);
  }

  /** The user's tab in front of the last focused regular window. */
  async function activeTab() {
    const win = await ext.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
    if (win && (win.type ?? 'normal') === 'normal' && !win.incognito) {
      const [tab] = await ext.tabs.query({ active: true, windowId: win.id });
      if (tab) return tab;
    }
    const tabs = await ext.tabs.query({ active: true, windowType: 'normal' });
    return tabs.find((t) => !t.incognito) ?? null;
  }

  /** Records that a tool started using a tab, for the indicator. */
  async function begin(session, tab, ctx, { show = false } = {}) {
    if (!ctx.touched.includes(tab.id)) ctx.touched.push(tab.id);
    if (ctx.begun.includes(tab.id)) return;
    ctx.begun.push(tab.id);
    await activity.begin(session, tab, ctx.text, { show });
  }

  function touch(ctx, tabId) {
    if (tabId != null && !ctx.touched.includes(tabId)) ctx.touched.push(tabId);
  }

  /**
   * Resolves the tab a page tool acts on and checks tab scope and site access. With `fallback`
   * (reading tools), a session without a current tab uses the user's active tab when tab access
   * is set to all tabs; that tab becomes the current tab.
   */
  async function pageTab(session, args, ctx, { fallback = false, show = false } = {}) {
    const settings = await getSettings();
    let tabId = args.tabId ?? session.currentTabId;
    if (args.tabId == null && tabId != null && !(await ext.tabs.get(tabId).catch(() => null))) {
      state.removeTab(tabId);
      if (session.currentTabId === tabId) session.currentTabId = null;
      tabId = null;
    }
    if (tabId == null && fallback && settings.tabScope === 'all') {
      const active = await activeTab();
      if (active) {
        tabId = active.id;
        ctx.adopted = true;
      }
    }
    if (tabId == null) {
      throw new ToolError(
        settings.tabScope === 'all'
          ? 'No current tab. Call tabs_list and pass tabId, or use tab_select, tab_open or navigate.'
          : 'No current tab. Use tab_open or navigate first.',
      );
    }
    let tab;
    try {
      tab = await getTab(tabId);
    } catch (err) {
      state.removeTab(tabId);
      throw err;
    }
    const scope = await scopeOf(session, tab, settings);
    if (!scope) throw await outOfScope(session, tab, settings);
    if (tab.discarded) {
      checkTarget(tab, settings, scope);
      await sites.ensureAllowed(session, tab.url);
      // The browser unloaded this tab to save memory; load it again before reading it.
      await ext.tabs.reload(tab.id).catch(() => {});
      await waitForComplete(tab.id, 15_000, { expectWeb: true });
      tab = await getTab(tabId);
    }
    if (tab.status === 'loading') {
      await waitForComplete(tab.id, 10_000);
      tab = await getTab(tabId);
    }
    if (!isWebUrl(tab.url)) {
      if (ctx.adopted) {
        throw new ToolError(`The tab in front of the user's window (tab ${tabId}) is a browser page, not a website. Call tabs_list and pass tabId, or use tab_open.`);
      }
      throw new ToolError(`Tab ${tabId} is not a website. Only http(s) pages can be used.`);
    }
    checkTarget(tab, settings, scope);
    await sites.ensureAllowed(session, tab.url);
    if (!(await scopeOf(session, tab, await getSettings()))) throw new ToolError('Tab access was revoked.');
    if (session.currentTabId !== tabId) {
      session.currentTabId = tabId;
      state.save();
    }
    await begin(session, tab, ctx, { show });
    return tab;
  }

  function rememberDoc(tag, tabId) {
    if (typeof tag !== 'string' || !/^[a-z0-9]{4}$/.test(tag)) return;
    docTags.delete(tag);
    docTags.set(tag, tabId);
    if (docTags.size > MAX_DOC_TAGS) docTags.delete(docTags.keys().next().value);
  }

  /** Refs carry the tag of the page load that made them; catch refs from another tab early. */
  async function checkRefs(session, tab, refs) {
    for (const ref of refs) {
      const tag = REF_TAG.exec(String(ref ?? '').trim())?.[1];
      const owner = tag ? docTags.get(tag) : undefined;
      if (owner == null || owner === tab.id) continue;
      const other = await ext.tabs.get(owner).catch(() => null);
      const usable = other && (await scopeOf(session, other, await getSettings()));
      throw new ToolError(
        usable
          ? `Ref ${ref} is from tab ${owner}, not tab ${tab.id}. Pass tabId ${owner}, or call find or read_page on tab ${tab.id} for its refs.`
          : `Ref ${ref} is from another tab. Call find or read_page on tab ${tab.id} for its refs.`,
      );
    }
  }

  async function page(tab, session, ctx, cmd, args, timeoutMs) {
    const refs = [args.ref, ...(Array.isArray(args.fields) ? args.fields.map((f) => f?.ref) : [])].filter(Boolean);
    if (refs.length) await checkRefs(session, tab, refs);
    const result = await runInPage(tab, cmd, { ...args, indicator: { client: session.label, action: ctx.text } }, timeoutMs);
    if (result?.doc) rememberDoc(result.doc, tab.id);
    return result;
  }

  async function reportNavigation(session, ctx, tabId, seen, before) {
    const parts = [];
    const tab = await ext.tabs.get(tabId).catch(() => null);
    if (tab && before && tab.url !== before.url) {
      const decision = await sites.decision(tab.url);
      if (decision === 'allowed') {
        parts.push(seen.loading ? `The page navigated to ${tab.url}.` : `The URL changed to ${tab.url}.`);
      } else {
        parts.push(seen.loading ? 'The page navigated.' : 'The URL changed.');
        if (decision === 'ask') parts.push('The new site needs the user\'s approval before it can be read; the next page tool will ask.');
        if (decision === 'blocked') parts.push('The user blocked the new site, so it cannot be read.');
      }
    }
    for (const id of seen.newTabs) {
      const t = await ext.tabs.get(id).catch(() => null);
      if (!t || !isRegularTab(t, await windowOf(t.windowId))) continue;
      if (!state.scopeOf(session.id, id)) {
        state.addTab(session, id);
        await groupTab(state, session, id);
      }
      session.currentTabId = id;
      state.save();
      touch(ctx, id);
      parts.push(`It opened tab ${id}, which is now the current tab.`);
    }
    return parts.length ? ` ${parts.join(' ')}` : '';
  }

  /** Runs an action that may navigate or open tabs, then reports what happened. */
  async function act(session, ctx, tab, cmd, args, timeoutMs) {
    const watcher = watchActivity(tab.id);
    let result;
    try {
      // A page that unloads mid-action never answers; treat a started navigation as completion.
      const call = page(tab, session, ctx, cmd, args, timeoutMs);
      call.catch(() => {});
      const verbs = { click: 'Clicked', type: 'Typed the text', fill: 'Filled the fields', keys: `Pressed ${args.keys}` };
      const navigated = watcher.loadingStarted.then(() => sleep(1500)).then(() => ({ text: `${verbs[cmd] ?? 'Done'}; the page started navigating.` }));
      result = await Promise.race([call, navigated]);
    } catch (err) {
      watcher.stop();
      if (err.code === 'NAVIGATED') {
        const seen = await watchActivity(tab.id).settle(200);
        return { text: `The action ran and the page navigated.${await reportNavigation(session, ctx, tab.id, seen, tab)}` };
      }
      throw err;
    }
    let extra = '';
    if (result.openUrl) {
      const target = url(result.openUrl);
      await sites.ensureAllowed(session, target);
      const placement = (await getSettings()).tabPlacement;
      const opened = await openAgentTab(state, session, target, { placement, openerTabId: tab.id });
      touch(ctx, opened.id);
      await waitForComplete(opened.id, 20_000, { expectWeb: true });
      extra = ` The link opened in new tab ${opened.id}, which is now the current tab.`;
    }
    const seen = await watcher.settle();
    return { text: `${result.text}${extra}${await reportNavigation(session, ctx, tab.id, seen, tab)}` };
  }

  /**
   * Adds the adopted-tab note and structured tab details. The server prints the details below
   * the result, once per tab or URL change in a batch; they are never parsed from page text.
   */
  async function withFooter(session, ctx, result, tabId) {
    const tab = await ext.tabs.get(tabId ?? session.currentTabId).catch(() => null);
    const note = ctx.adopted && tab ? `\n\n(No tab was selected, so this used the user's active tab ${tab.id}; it is now your current tab.)` : '';
    const out = { ...result, text: `${result.text}${note}` };
    delete out.doc;
    if (!out.tabShown && tab && (await sites.decision(tab.url)) === 'allowed') out.tab = tabMeta(tab);
    return out;
  }

  function loadedText(tab, timedOut) {
    const head = timedOut ? `Still loading ${tab.url} in tab ${tab.id} after 25 s.` : `Loaded ${tab.url} in tab ${tab.id}.`;
    return `${head} Title: ${JSON.stringify(tab.title || '')}.`;
  }

  async function finishNavigation(session, tabId, timedOut) {
    let tab = await getTab(tabId);
    if (!isWebUrl(tab.url)) return { text: 'The destination is not a website.', isError: true };
    try {
      await sites.ensureAllowed(session, tab.url);
    } catch (err) {
      const blocked = (await sites.decision(tab.url)) === 'blocked';
      return { text: blocked ? 'The destination is blocked.' : err.message, isError: true };
    }
    if (!timedOut) tab = (await settleTitle(tabId)) ?? tab;
    // The page may have redirected while its title settled.
    const again = await recheckTab(session, tabId);
    if (again.problem) return again.problem;
    tab = again.tab;
    return { text: loadedText(tab, timedOut), tab: tabMeta(tab), tabShown: true };
  }

  /**
   * Looks at a tab again after waiting on it, before its title or URL is reported: a page can
   * redirect late, to a blocked site or out of the session's scope. Never asks the user; a site
   * that needs approval is reported without its address, and the next page tool asks.
   * Returns { tab } or { problem } (a result without the new title or URL).
   */
  async function recheckTab(session, tabId) {
    const tab = await ext.tabs.get(tabId).catch(() => null);
    if (!tab) return { problem: { text: `Tab ${tabId} was closed.`, isError: true } };
    const settings = await getSettings();
    if (!(await scopeOf(session, tab, settings))) return { problem: { text: `Tab ${tabId} is no longer available to this session.`, isError: true } };
    if (!isWebUrl(tab.url)) return { problem: { text: 'The page then left the web: the tab no longer shows an http(s) page.', isError: true } };
    const decision = await sites.decision(tab.url);
    if (decision === 'allowed') return { tab };
    if (decision === 'ask') {
      return { problem: { text: `The page in tab ${tabId} then redirected to another site, which needs the user's approval; the next page tool will ask for it.` } };
    }
    return { problem: { text: 'The page then redirected to a blocked site.', isError: true } };
  }

  function waitArgs(cond) {
    if (!cond || typeof cond !== 'object') return null;
    if (!cond.text && !cond.textGone && !cond.selector) throw new ToolError('waitFor needs text, textGone or selector.');
    const { text, textGone, selector, state: s, minCount, stableMs, timeout } = cond;
    return { text, textGone, selector, state: s, minCount, stableMs, timeout };
  }

  /** After a navigation that loaded, waits for content on the new page and rereads its title. */
  async function navigationWait(session, ctx, tabId, result, cond) {
    if (!cond || result.isError || !result.tab) return result;
    try {
      const w = await tools.wait_for(session, { ...cond, tabId }, ctx);
      // The wait can outlast a late redirect: check the tab before reporting its title.
      const again = await recheckTab(session, tabId);
      if (again.problem) return { ...again.problem, isError: true, text: `The page loaded and waitFor held. ${again.problem.text}` };
      return { text: `${loadedText(again.tab, false)} ${w.text}`, tab: tabMeta(again.tab), tabShown: true, refs: w.refs };
    } catch (err) {
      return { ...result, isError: true, text: `${result.text} The page loaded, but waitFor failed: ${err.message}` };
    }
  }

  /** Optional wait after an action, on the session's current tab (it may be a new tab). */
  async function afterAction(session, ctx, result, cond) {
    if (!cond) return result;
    try {
      const w = await tools.wait_for(session, cond, ctx);
      return { text: `${result.text} ${w.text}`, refs: w.refs };
    } catch (err) {
      return { isError: true, text: `${result.text} Then waitFor failed: ${err.message}` };
    }
  }

  /** Shows "Loading …" on the page a navigation leaves, when the agent may use that page. */
  async function beginNavigation(session, tab, ctx) {
    const show = isWebUrl(tab.url) && (await sites.decision(tab.url)) === 'allowed';
    await begin(session, tab, ctx, { show });
  }

  /**
   * Tabs this session may use, as [{ tab, scope }] in window and tab order, and how many other
   * tabs were left out and why. Private windows are never counted.
   */
  async function listedTabs(session, settings) {
    const out = [];
    const hidden = { others: new Map(), browserPages: 0, otherWindows: 0, notShared: 0, webTabs: 0 };
    const windows = new Map();
    for (const win of await ext.windows.getAll({ windowTypes: ['normal'] })) {
      windows.set(win.id, { type: win.type ?? 'normal', incognito: Boolean(win.incognito) });
    }
    for (const tab of await ext.tabs.query({})) {
      const win = windows.get(tab.windowId) ?? null;
      if (tab.incognito || win?.incognito) continue;
      const scope = await scopeOf(session, tab, settings, win);
      if (!scope) {
        if (!win) {
          hidden.otherWindows++;
          continue;
        }
        const owner = state.ownerOf(tab.id);
        if (owner && owner.id !== session.id) {
          const label = state.displayLabel(owner);
          hidden.others.set(label, (hidden.others.get(label) ?? 0) + 1);
        } else if (isWebUrl(tab.url)) {
          hidden.notShared++;
          hidden.webTabs++;
        }
        continue;
      }
      if (isWebUrl(tab.url)) hidden.webTabs++;
      // The user's browser pages (new tab, settings) are not listed; agent tabs always are.
      if (scope === 'user' && !isWebUrl(tab.url)) {
        hidden.browserPages++;
        continue;
      }
      out.push({ tab, scope });
    }
    out.sort((a, b) => a.tab.windowId - b.tab.windowId || a.tab.index - b.tab.index);
    return { listed: out, hidden };
  }

  function hiddenSummary(hidden, settings) {
    const parts = [];
    const others = [...hidden.others.values()].reduce((a, b) => a + b, 0);
    if (others) parts.push(`${plural(others, 'tab')} of other agent sessions (${[...hidden.others].map(([label, n]) => `${label}: ${n}`).join(', ')})`);
    if (settings.tabScope !== 'all' && hidden.notShared) parts.push(`${plural(hidden.notShared, "of the user's tabs", "of the user's tabs")} that the user has not shared`);
    if (hidden.browserPages) parts.push(`${plural(hidden.browserPages, 'browser page')} (new tab, settings and similar)`);
    if (hidden.otherWindows) parts.push(`${plural(hidden.otherWindows, 'tab')} in popup or app windows`);
    return parts.length ? `Not listed: ${parts.join('; ')}.` : '';
  }

  async function nextPage(session, ctx, tab, locate, name, timeoutMs) {
    const watcher = watchActivity(tab.id);
    let r;
    try {
      const call = page(tab, session, ctx, 'tableNext', { ...locate, next: name });
      call.catch(() => {});
      const navigated = watcher.loadingStarted.then(() => sleep(300)).then(() => ({ clicked: true }));
      r = await Promise.race([call, navigated]);
    } catch (err) {
      if (err.code !== 'NAVIGATED') {
        watcher.stop();
        throw err;
      }
      r = { clicked: true };
    }
    if (!r.clicked) {
      watcher.stop();
      return r;
    }
    const seen = await watcher.settle(300);
    if (seen.loading) {
      await waitForComplete(tab.id, Math.max(1000, Math.min(25_000, timeoutMs)));
      return { ...r, navigated: true };
    }
    return r;
  }

  const tools = {
    async status(session, args, ctx) {
      return tools.tabs_list(session, {}, ctx);
    },

    async tabs_list(session, args = {}) {
      const settings = await getSettings();
      const { listed, hidden } = await listedTabs(session, settings);
      const windowIds = [...new Set(listed.map(({ tab }) => tab.windowId))];
      const query = String(args.query ?? '').trim().toLowerCase();
      const lines = [];
      let matched = 0;
      let candidates = 0;
      for (const { tab, scope } of listed) {
        const site = siteDecision(tab.url, settings, state.grants);
        if (site === 'unsupported' && !(scope === 'agent' && tab.url === 'about:blank')) {
          hidden.browserPages++;
          continue;
        }
        candidates++;
        if (query) {
          // Match only what the line shows: nothing but the origin of a site that awaits approval.
          const visible = site === 'allowed' ? `${tab.title ?? ''} ${tab.url ?? ''}` : site === 'ask' ? displayOrigin(originOf(tab.url)) : '';
          if (!visible.toLowerCase().includes(query)) continue;
        }
        matched++;
        if (lines.length >= MAX_LISTED_TABS) continue;
        const windowLabel = windowIds.length > 1 ? `window ${windowIds.indexOf(tab.windowId) + 1}` : '';
        lines.push(tabLine(tab, { current: tab.id === session.currentTabId, scope, site, windowLabel }));
      }
      const header = accessSummary(settings);
      const who = state.displayLabel(session);
      const notListed = query ? '' : hiddenSummary(hidden, settings);
      if (!lines.length) {
        if (query) return { text: `${header}\nNo tabs match "${args.query}" (${plural(candidates, 'listed tab')} searched).` };
        const parts = [`${header}`, `No tabs for ${who} yet. Use tab_open or navigate.`];
        if (notListed) parts.push(notListed);
        if (settings.tabScope === 'all' && !hidden.webTabs) {
          parts.push(
            'This browser profile has no websites open in regular windows. If the user meant tabs in another browser or browser profile, Trap in Chrome has to be installed and paired there; browser_status lists the connected browsers.',
          );
        }
        return { text: parts.join('\n') };
      }
      const more = matched > lines.length ? `\n… and ${matched - lines.length} more. Pass query to filter by title or URL.` : '';
      const filtered = query ? `\n${plural(matched, 'tab')} of ${candidates} match "${args.query}".` : '';
      const hint = session.currentTabId == null && settings.tabScope === 'all' ? '\nNo current tab: reading tools use the tab in front; pass tabId or call tab_select to pick another.' : '';
      return { text: `${header}\nTabs for ${who} (* = current):\n${lines.join('\n')}${more}${filtered}${notListed ? `\n${notListed}` : ''}${hint}` };
    },

    async tab_open(session, args, ctx) {
      const target = args.url ? url(args.url) : 'about:blank';
      const cond = args.url ? waitArgs(args.waitFor) : null;
      if (args.url) await sites.ensureAllowed(session, target);
      const placement = (await getSettings()).tabPlacement;
      const tab = await openAgentTab(state, session, target, { background: args.background === true, placement });
      touch(ctx, tab.id);
      if (!args.url) return { text: `Opened empty tab ${tab.id}; it is now the current tab. Use navigate to load a page.` };
      const { timedOut } = await waitForComplete(tab.id, 25_000, { expectWeb: true });
      const r = await navigationWait(session, ctx, tab.id, await finishNavigation(session, tab.id, timedOut), cond);
      return { ...r, text: `Opened tab ${tab.id}. ${r.text}` };
    },

    async tab_select(session, args, ctx) {
      const settings = await getSettings();
      const tab = await getTab(args.tabId);
      const scope = await scopeOf(session, tab, settings);
      if (!scope) throw await outOfScope(session, tab, settings);
      checkTarget(tab, settings, scope);
      session.currentTabId = tab.id;
      state.save();
      if (args.focus !== false) await ext.tabs.update(tab.id, { active: true });
      touch(ctx, tab.id);
      return withFooter(session, ctx, { text: `Tab ${tab.id} is now the current tab.` }, tab.id);
    },

    async tab_close(session, args) {
      const settings = await getSettings();
      const tabId = args.tabId ?? session.currentTabId;
      if (tabId == null) throw new ToolError('No current tab to close.');
      const tab = await ext.tabs.get(tabId).catch(() => null);
      if (!tab) {
        state.removeTab(tabId);
        return { text: `Tab ${tabId} is already closed.` };
      }
      const scope = await scopeOf(session, tab, settings);
      if (!scope) throw await outOfScope(session, tab, settings);
      checkTarget(tab, settings, scope);
      const own = () => state.sessions[session.id]?.tabIds.filter((id) => id !== tabId).at(-1) ?? null;
      const release = () => {
        if (session.currentTabId === tabId) session.currentTabId = own();
        state.save();
        activity.hide(tabId);
        return session.currentTabId != null ? ` Your current tab is now ${session.currentTabId}.` : '';
      };
      if (scope === 'shared') {
        state.share(tabId, false);
        return { text: `Stopped using shared tab ${tabId}. It stays open for the user.${release()}` };
      }
      if (scope === 'user') {
        if (args.tabId == null || args.force !== true) {
          const next = release();
          return {
            isError: true,
            text: `Tab ${tabId} is the user's own tab, so it was left open and you stopped using it.${next} If the user asked you to close that tab, call tab_close with tabId ${tabId} and force true.`,
          };
        }
        await ext.tabs.remove(tabId).catch(() => {});
        state.removeTab(tabId);
        forgetGeometry(tabId);
        return { text: `Closed the user's tab ${tabId} as requested.${session.currentTabId != null ? ` Current tab is now ${session.currentTabId}.` : ''}` };
      }
      await ext.tabs.remove(tabId).catch(() => {});
      state.removeTab(tabId);
      forgetGeometry(tabId);
      const next = session.currentTabId;
      return { text: `Closed tab ${tabId}.${next != null ? ` Current tab is now ${next}.` : ' No tabs left; use tab_open to start again.'}` };
    },

    async navigate(session, args, ctx) {
      if (!args.url && !args.action) throw new ToolError('Pass url, or action back, forward or reload.');
      const cond = waitArgs(args.waitFor);
      const settings = await getSettings();
      let tabId = args.tabId ?? session.currentTabId;
      let tab = tabId != null ? await ext.tabs.get(tabId).catch(() => null) : null;
      if (tabId != null && !tab) {
        state.removeTab(tabId);
        if (args.tabId != null) throw new ToolError(`Tab ${tabId} no longer exists. Call tabs_list.`);
        tabId = null;
      }
      const scope = tab && (await scopeOf(session, tab, settings));
      if (tab && !scope) {
        if (args.tabId != null) throw await outOfScope(session, tab, settings);
        tabId = null;
        tab = null;
      }
      if (tab) checkTarget(tab, settings, scope);
      if (args.action) {
        if (tabId == null) throw new ToolError('No current tab. Use tab_open first.');
        await beginNavigation(session, tab, ctx);
        let nav = waitForNavigation(tabId);
        try {
          if (args.action === 'back') await ext.tabs.goBack(tabId);
          else if (args.action === 'forward') await ext.tabs.goForward(tabId);
          else await ext.tabs.reload(tabId);
        } catch (err) {
          nav.cancel();
          if (args.action === 'reload' || !/Cannot find/i.test(err.message)) throw new ToolError(`Could not go ${args.action}: ${err.message}`);
          // Browsers hide history entries created without a user gesture from the back button.
          // The page's own history still has them, so step through it directly.
          nav = waitForNavigation(tabId, { timeoutMs: 6_000 });
          await ext.scripting
            .executeScript({ target: { tabId }, func: (delta) => history.go(delta), args: [args.action === 'back' ? -1 : 1] })
            .catch(() => {});
          const { timedOut } = await nav.promise;
          if (timedOut) throw new ToolError(`There is no page to go ${args.action} to.`);
          forgetGeometry(tabId);
          return navigationWait(session, ctx, tabId, await finishNavigation(session, tabId, false), cond);
        }
        const { timedOut } = await nav.promise;
        forgetGeometry(tabId);
        return navigationWait(session, ctx, tabId, await finishNavigation(session, tabId, timedOut), cond);
      }
      const target = url(args.url);
      if (tabId == null) return tools.tab_open(session, { url: target, waitFor: args.waitFor }, ctx);
      await sites.ensureAllowed(session, target);
      await beginNavigation(session, tab, ctx);
      const nav = waitForNavigation(tabId);
      await ext.tabs.update(tabId, { url: target });
      const { timedOut } = await nav.promise;
      session.currentTabId = tabId;
      state.save();
      forgetGeometry(tabId);
      return navigationWait(session, ctx, tabId, await finishNavigation(session, tabId, timedOut), cond);
    },

    async read_page(session, args, ctx) {
      const tab = await pageTab(session, args, ctx, { fallback: true });
      const r = await page(tab, session, ctx, 'snapshot', { ref: args.ref, filter: args.filter, region: args.region, maxChars: args.maxChars ?? 20_000 }, 20_000);
      return withFooter(session, ctx, r, tab.id);
    },

    async find(session, args, ctx) {
      const tab = await pageTab(session, args, ctx, { fallback: true });
      const r = await page(tab, session, ctx, 'find', { query: args.query, selector: args.selector, limit: args.limit ?? 10 });
      return withFooter(session, ctx, r, tab.id);
    },

    async get_text(session, args, ctx) {
      const tab = await pageTab(session, args, ctx, { fallback: true });
      const r = await page(
        tab,
        session,
        ctx,
        'text',
        { ref: args.ref, region: args.region, links: args.links, offset: args.offset ?? 0, maxChars: args.maxChars ?? 15_000, grep: args.grep, context: args.context ?? 0, near: args.near },
        20_000,
      );
      return withFooter(session, ctx, r, tab.id);
    },

    async extract_table(session, args, ctx) {
      const started = Date.now();
      // At most EXTRACT_BUDGET_MS, and never past the time the server waits for this call.
      const deadline = Math.min(started + EXTRACT_BUDGET_MS, ctx.deadline ?? Infinity);
      const outOfTime = (p) => `Stopped after page ${p}: the time for this call (${Math.round((deadline - started) / 1000)} s) ran out.`;
      let tab = await pageTab(session, args, ctx, { fallback: true });
      const maxRows = Math.floor(clamp(args.maxRows, 1, 5000, 500));
      const timeout = clamp(args.timeout, 0.5, 60, 15);
      const waitRows = Math.floor(clamp(args.waitRows, 0, 5000, 1));
      const nextName = typeof args.pages?.next === 'string' && args.pages.next.trim() ? args.pages.next.trim() : null;
      const maxPages = nextName ? Math.floor(clamp(args.pages.max, 1, 50, 5)) : 1;
      const locate = { selector: args.selector, ref: args.ref, index: args.index ?? 0 };
      const notes = [];
      const rows = [];
      let columns = null;
      let pages = 0;
      let complete = true;
      let lang = '';
      let label = 'Table';
      let tableRef = null;
      let previous = null; // signature of the last page read
      const seen = new Map(); // page signature -> page number, to catch pages that repeat
      let chars = 0;
      const stop = (note) => {
        if (note) notes.push(note);
        complete = false;
      };
      const remaining = () => deadline - Date.now();
      /** Is the tab still ours, on an allowed site, and are agents still running? */
      const stillAllowed = async (p) => {
        if (isPaused()) {
          stop(`Stopped after page ${p}: the user paused agents.`);
          return false;
        }
        try {
          tab = await pageTab(session, { tabId: tab.id }, ctx);
          return true;
        } catch (err) {
          stop(`Stopped after page ${p}: ${err.message}`);
          return false;
        }
      };
      for (let p = 1; p <= maxPages; p++) {
        if (isPaused()) {
          stop('Stopped: the user paused agents.');
          break;
        }
        if (p > 1 && remaining() < 1500) {
          stop(outOfTime(p - 1));
          break;
        }
        const wait = Math.max(0.5, Math.min(timeout, (remaining() - 1000) / 1000));
        const r = await page(
          tab,
          session,
          ctx,
          'table',
          { ...locate, scrollIntoView: args.scrollIntoView !== false, waitRows, timeout: wait, changedFrom: p > 1 ? previous : null, limit: maxRows - rows.length + 1 },
          wait * 1000 + 20_000,
        );
        const t = r.table;
        if (p > 1 && t.unchanged) {
          stop(`The table did not change within ${Math.round(wait * 10) / 10} s after clicking ${JSON.stringify(nextName)} on page ${p - 1}; stopped there.`);
          break;
        }
        if (p > 1 && seen.has(t.signature)) {
          stop(`Page ${p} shows the same rows as page ${seen.get(t.signature)} (the pages wrapped around, or the site ignored the click); it was not added again.`);
          break;
        }
        seen.set(t.signature, p);
        previous = t.signature;
        pages = p;
        label = t.label;
        tableRef = t.ref;
        lang ||= t.lang;
        if (!columns) {
          columns = uniqueColumns(t.columns);
        } else if (t.columns.join('\u0001') !== columns.slice(0, t.columns.length).join('\u0001')) {
          notes.push(`Page ${p} has different column names; its cells follow the first page's columns.`);
        }
        const width = Math.max(0, ...t.rows.map((row) => row.length));
        if (width > columns.length) columns = uniqueColumns([...columns, ...Array.from({ length: width - columns.length }, () => '')]);
        if (t.wide) stop('The table has more than 200 columns; only the first 200 were read.');
        if (t.virtual?.advertised && t.virtual.advertised > t.virtual.present) {
          stop(
            `The grid says it has ${t.virtual.advertised} rows (aria-rowcount), but only ${t.virtual.present} are in the page: it renders rows as it scrolls. Filter it, or scroll it with its ref and extract again.`,
          );
        } else if (t.virtual?.gaps || t.virtual?.skippedBefore) {
          stop('Row numbers in the grid skip (aria-rowindex): rows in between are not in the page, so this page is partial.');
        }
        if (t.empty) {
          stop(`${plural(t.empty, 'row')} on page ${p} stayed empty${args.scrollIntoView === false ? ' (pass scrollIntoView true to load lazy rows)' : ' (still loading when the timeout ended)'}; first: ref ${t.emptyRef}.`);
        }
        if (!t.rows.length) {
          if (waitRows > 0) stop(p === 1 ? `The table had no data rows after ${Math.round(wait * 10) / 10} s.` : `Page ${p} had no data rows after ${Math.round(wait * 10) / 10} s.`);
          else notes.push(p === 1 ? 'The table has no data rows.' : `Page ${p} has no data rows.`);
        } else if (t.short) {
          stop(`Page ${p} had ${plural(t.rows.length, 'row')} when the timeout ended; waitRows asked for ${waitRows}.`);
        }
        const room = maxRows - rows.length;
        const add = t.rows.slice(0, room);
        rows.push(...add);
        chars += add.reduce((n, row) => n + row.reduce((m, c) => m + c.length + 1, 0), 0);
        if (t.rows.length > room) {
          stop(`Stopped at maxRows ${maxRows}; the table has more rows.`);
          break;
        }
        if (chars > EXTRACT_MAX_CHARS) {
          stop(`Stopped after page ${p}: about ${Math.round(chars / 1e6)} MB of text were read. Pass a smaller maxRows or a narrower selector.`);
          break;
        }
        if (t.more) {
          stop(`Page ${p} has more rows than could be read at once; pass a smaller maxRows or a narrower selector.`);
          break;
        }
        if (!nextName) break;
        // At maxRows or pages.max: only look whether there is more, never click.
        if (rows.length >= maxRows || p === maxPages) {
          const probe = await page(tab, session, ctx, 'tableNext', { ...locate, next: nextName, probe: true }).catch(() => null);
          if (probe?.enabled) stop(rows.length >= maxRows ? `Stopped at maxRows ${maxRows}; ${JSON.stringify(nextName)} is still enabled, so there may be more pages.` : `Stopped after pages.max ${maxPages}; ${JSON.stringify(nextName)} is still enabled.`);
          break;
        }
        if (remaining() < 1500) {
          stop(outOfTime(p));
          break;
        }
        if (!(await stillAllowed(p))) break;
        const step = await nextPage(session, ctx, tab, locate, nextName, remaining());
        if (step.noTable) {
          stop(`The table was gone before clicking ${JSON.stringify(nextName)}; stopped after page ${p}.`);
          break;
        }
        if (step.missing) {
          if (p === 1) stop(`No button or link named ${JSON.stringify(nextName)} was found, so only one page was read.`);
          break;
        }
        if (step.disabled) break; // the last page
        if (step.openUrl) {
          stop(`${JSON.stringify(nextName)} opens a new tab; stopped.`);
          break;
        }
        if (step.navigated && args.ref) {
          stop('The page navigated to the next page, so the table ref no longer applies; pass selector to follow pages that load separately.');
          break;
        }
        // The click may have navigated or redirected: check the tab again before reading it.
        if (!(await stillAllowed(p))) break;
        if (step.navigated) previous = null; // a new document: read it as it is, repeats are caught by signature
      }
      columns ??= [];
      const objects = rowsToObjects(columns, rows, { lang });
      const head = `${label.charAt(0).toUpperCase()}${label.slice(1)}`;
      const summary = `${head}: ${plural(rows.length, 'row')} × ${plural(columns.length, 'column')} from ${plural(pages, 'page')}${complete ? ', complete' : ', incomplete'}.`;
      const body =
        args.format === 'csv'
          ? `${notes.length ? `${notes.join(' ')}\n` : ''}${toCsv(columns, objects)}`
          : toJson({ columns, rows: objects, pages, complete, notes });
      return withFooter(session, ctx, { text: `${summary}\n${body}`, refs: tableRef ? [tableRef] : [] }, tab.id);
    },

    async click(session, args, ctx) {
      const tab = await pageTab(session, args, ctx);
      const cond = waitArgs(args.waitFor);
      const a = { ref: args.ref, button: args.button, clickCount: args.clickCount, modifiers: args.modifiers };
      if (!args.ref && typeof args.x === 'number' && typeof args.y === 'number') Object.assign(a, toCssPoint(tab.id, args.x, args.y));
      return withFooter(session, ctx, await afterAction(session, ctx, await act(session, ctx, tab, 'click', a), cond), undefined);
    },

    async hover(session, args, ctx) {
      const tab = await pageTab(session, args, ctx);
      const a = { ref: args.ref };
      if (!args.ref && typeof args.x === 'number' && typeof args.y === 'number') Object.assign(a, toCssPoint(tab.id, args.x, args.y));
      return withFooter(session, ctx, await page(tab, session, ctx, 'hover', a), tab.id);
    },

    async type_text(session, args, ctx) {
      const tab = await pageTab(session, args, ctx);
      return withFooter(session, ctx, await act(session, ctx, tab, 'type', { ref: args.ref, text: args.text, mode: args.mode, submit: args.submit }), undefined);
    },

    async fill_form(session, args, ctx) {
      const tab = await pageTab(session, args, ctx);
      return withFooter(session, ctx, await act(session, ctx, tab, 'fill', { fields: args.fields }), undefined);
    },

    async press_key(session, args, ctx) {
      const tab = await pageTab(session, args, ctx);
      const cond = waitArgs(args.waitFor);
      const r = await act(session, ctx, tab, 'keys', { keys: args.keys, ref: args.ref, repeat: args.repeat ?? 1 });
      return withFooter(session, ctx, await afterAction(session, ctx, r, cond), undefined);
    },

    async scroll(session, args, ctx) {
      const tab = await pageTab(session, args, ctx);
      const cond = waitArgs(args.waitFor);
      const r = await page(tab, session, ctx, 'scroll', { ref: args.ref, direction: args.direction, amount: args.amount });
      return withFooter(session, ctx, await afterAction(session, ctx, r, cond), tab.id);
    },

    async wait_for(session, args, ctx) {
      const hasCondition = args.text || args.textGone || args.selector || args.ref;
      if (!hasCondition) {
        if (args.minCount != null || args.stableMs != null) throw new ToolError('minCount and stableMs need a selector, ref or text.');
        const seconds = Math.min(Math.max(Number(args.seconds ?? 1), 0), 30);
        await sleep(seconds * 1000);
        return { text: `Waited ${seconds} s.` };
      }
      if (args.seconds) await sleep(Math.min(args.seconds, 30) * 1000);
      const timeout = Math.min(Math.max(Number(args.timeout ?? 10), 0.5), 60);
      const deadline = Date.now() + timeout * 1000;
      const condition = { text: args.text, textGone: args.textGone, selector: args.selector, ref: args.ref, state: args.state, minCount: args.minCount, stableMs: args.stableMs };
      for (let attempt = 0; attempt < 4; attempt++) {
        const tab = await pageTab(session, args, ctx, { fallback: true });
        const remaining = Math.max(0.5, (deadline - Date.now()) / 1000);
        const watcher = watchActivity(tab.id);
        try {
          const call = page(tab, session, ctx, 'wait', { ...condition, timeout: remaining }, remaining * 1000 + 5000);
          call.catch(() => {});
          // If the page navigates, the old document never answers: continue on the new one.
          const navigated = watcher.loadingStarted.then(() => ({ navigated: true }));
          const r = await Promise.race([call, navigated]);
          if (!r.navigated) return withFooter(session, ctx, r, tab.id);
          if (args.ref) throw new ToolError(`The page navigated while waiting, so ref ${args.ref} no longer exists. Wait with selector or text instead.`);
        } catch (err) {
          if (err.code !== 'NAVIGATED' || Date.now() > deadline) throw err;
          if (args.ref) throw new ToolError(`The page navigated while waiting, so ref ${args.ref} no longer exists. Wait with selector or text instead.`);
        } finally {
          watcher.stop();
        }
        if (Date.now() > deadline) break;
        await waitForComplete(tab.id, Math.max(500, deadline - Date.now()));
      }
      throw new ToolError(`Timed out after ${timeout} s; the page navigated while waiting and the condition was not met.`);
    },

    async screenshot(session, args, ctx) {
      if (args.ref && args.clip) throw new ToolError('Pass ref or clip, not both.');
      const tab = await pageTab(session, args, ctx, { fallback: true, show: args.focus !== false });
      if (args.ref) await checkRefs(session, tab, [args.ref]);
      const r = await captureTab(tab, { ref: args.ref, clip: args.clip, format: args.format, quality: args.quality, focus: args.focus !== false });
      return withFooter(session, ctx, r, tab.id);
    },
  };

  return {
    /**
     * Runs one tool. `timeoutMs` is how long the server waits for the answer (sent by 0.3 hubs);
     * long tools finish a few seconds before it instead of working on after the caller gave up.
     */
    async run(sessionInfo, name, args = {}, { timeoutMs } = {}) {
      const fn = tools[name];
      if (!fn) throw new ToolError(`Unknown tool ${name}. Update the extension and server to the same version.`);
      const session = state.session(sessionInfo);
      const input = args ?? {};
      const wait = Number(timeoutMs);
      const deadline = Number.isFinite(wait) && wait > 0 ? Date.now() + Math.max(1_000, Math.min(wait, 600_000) - 5_000) : Infinity;
      const ctx = { name, text: activityText(name, input), begun: [], touched: [], adopted: false, deadline };
      try {
        return await fn(session, input, ctx);
      } finally {
        if (ctx.touched.length) activity.finish(session, ctx, session.currentTabId).catch(() => {});
      }
    },
    /** Exposed for the popup and tests. */
    scopeOf,
  };
}
