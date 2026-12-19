import { ext, sleep, ToolError } from '../lib/ext.js';
import { activityText, displayOrigin, isRegularTab, isWebUrl, normalizeUrl, originOf, PolicyError, siteDecision } from '../lib/policy.js';
import { captureTab, forgetGeometry, toCssPoint } from './capture.js';
import { runInPage } from './page.js';
import { getSettings } from './store.js';
import { footer, getTab, groupTab, openAgentTab, tabLine, waitForComplete, waitForNavigation, watchActivity } from './tabs.js';

const MAX_LISTED_TABS = 100;

/** One-line summary of the access the user's settings give agents. */
export function accessSummary(settings) {
  const tabs = settings.tabScope === 'all' ? 'every regular tab in this browser' : 'only tabs you open and tabs the user shares';
  const sites = settings.siteMode === 'all' ? 'every website except sites the user blocked' : 'new sites need the user\'s approval';
  return `Access (set by the user): ${tabs}; ${sites}.`;
}

/** Implements every browser tool for one agent session. */
export function createTools({ state, sites, activity }) {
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
   * 'user' (a regular tab, with tab access set to all tabs) or null. Tabs another agent session
   * opened stay with that session. `win` may be passed when already known.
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
    if (owner && owner.id !== session.id) return new ToolError(`Tab ${tab.id} belongs to another agent session (${owner.label}). Use your own tabs; call tabs_list.`);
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

  const page = (tab, session, ctx, cmd, args, timeoutMs) =>
    runInPage(tab, cmd, { ...args, indicator: { client: session.label, action: ctx.text } }, timeoutMs);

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

  async function withFooter(session, ctx, result, tabId) {
    const tab = await ext.tabs.get(tabId ?? session.currentTabId).catch(() => null);
    const note = ctx.adopted && tab ? `\n\n(No tab was selected, so this used the user's active tab ${tab.id}; it is now your current tab.)` : '';
    const details = tab && (await sites.decision(tab.url)) === 'allowed' ? footer(tab) : '';
    return { ...result, text: `${result.text}${note}${details}` };
  }

  async function finishNavigation(session, tabId, timedOut) {
    const tab = await getTab(tabId);
    if (!isWebUrl(tab.url)) return { text: 'The destination is not a website.', isError: true };
    try {
      await sites.ensureAllowed(session, tab.url);
    } catch (err) {
      const blocked = (await sites.decision(tab.url)) === 'blocked';
      return { text: blocked ? 'The destination is blocked.' : err.message, isError: true };
    }
    const text = timedOut ? `Still loading ${tab.url} after 25 s.` : `Loaded ${tab.url}.`;
    return { text: `${text} Title: ${JSON.stringify(tab.title || '')}.${footer(tab)}` };
  }

  /** Shows "Loading …" on the page a navigation leaves, when the agent may use that page. */
  async function beginNavigation(session, tab, ctx) {
    const show = isWebUrl(tab.url) && (await sites.decision(tab.url)) === 'allowed';
    await begin(session, tab, ctx, { show });
  }

  /** Tabs this session may use, as [{ tab, scope }] in window and tab order. */
  async function listedTabs(session, settings) {
    const out = [];
    if (settings.tabScope !== 'all') {
      const ids = [...new Set([...(state.sessions[session.id]?.tabIds ?? []), ...state.shared])];
      for (const id of ids) {
        const tab = await ext.tabs.get(id).catch(() => null);
        if (!tab) state.removeTab(id);
        else if (await scopeOf(session, tab, settings)) out.push({ tab, scope: state.scopeOf(session.id, id) });
      }
      return out;
    }
    const windows = new Map();
    for (const win of await ext.windows.getAll({ windowTypes: ['normal'] })) {
      windows.set(win.id, { type: win.type ?? 'normal', incognito: Boolean(win.incognito) });
    }
    for (const tab of await ext.tabs.query({})) {
      const scope = await scopeOf(session, tab, settings, windows.get(tab.windowId) ?? null);
      if (!scope) continue;
      // The user's browser pages (new tab, settings) are not listed; agent tabs always are.
      if (scope === 'user' && !isWebUrl(tab.url)) continue;
      out.push({ tab, scope });
    }
    out.sort((a, b) => a.tab.windowId - b.tab.windowId || a.tab.index - b.tab.index);
    return out;
  }

  const tools = {
    async status(session, args, ctx) {
      return tools.tabs_list(session, {}, ctx);
    },

    async tabs_list(session, args = {}) {
      const settings = await getSettings();
      const listed = await listedTabs(session, settings);
      const windowIds = [...new Set(listed.map(({ tab }) => tab.windowId))];
      const query = String(args.query ?? '').trim().toLowerCase();
      const lines = [];
      let matched = 0;
      for (const { tab, scope } of listed) {
        const site = siteDecision(tab.url, settings, state.grants);
        if (site === 'unsupported' && !(scope === 'agent' && tab.url === 'about:blank')) continue;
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
      if (!lines.length) {
        if (query) return { text: `${header}\nNo tabs match "${args.query}".` };
        return { text: `${header}\nNo tabs for ${session.label} yet. Use tab_open or navigate.` };
      }
      const more = matched > lines.length ? `\n… and ${matched - lines.length} more. Pass query to filter by title or URL.` : '';
      const hint = session.currentTabId == null && settings.tabScope === 'all' ? '\nNo current tab: reading tools use the tab in front; pass tabId or call tab_select to pick another.' : '';
      return { text: `${header}\nTabs for ${session.label} (* = current):\n${lines.join('\n')}${more}${hint}` };
    },

    async tab_open(session, args, ctx) {
      const target = args.url ? url(args.url) : 'about:blank';
      if (args.url) await sites.ensureAllowed(session, target);
      const placement = (await getSettings()).tabPlacement;
      const tab = await openAgentTab(state, session, target, { background: args.background === true, placement });
      touch(ctx, tab.id);
      if (!args.url) return { text: `Opened empty tab ${tab.id}; it is now the current tab. Use navigate to load a page.` };
      const { timedOut } = await waitForComplete(tab.id, 25_000, { expectWeb: true });
      const r = await finishNavigation(session, tab.id, timedOut);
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
          return finishNavigation(session, tabId, false);
        }
        const { timedOut } = await nav.promise;
        forgetGeometry(tabId);
        return finishNavigation(session, tabId, timedOut);
      }
      const target = url(args.url);
      if (tabId == null) return tools.tab_open(session, { url: target }, ctx);
      await sites.ensureAllowed(session, target);
      await beginNavigation(session, tab, ctx);
      const nav = waitForNavigation(tabId);
      await ext.tabs.update(tabId, { url: target });
      const { timedOut } = await nav.promise;
      session.currentTabId = tabId;
      state.save();
      forgetGeometry(tabId);
      return finishNavigation(session, tabId, timedOut);
    },

    async read_page(session, args, ctx) {
      const tab = await pageTab(session, args, ctx, { fallback: true });
      const r = await page(tab, session, ctx, 'snapshot', { ref: args.ref, filter: args.filter, maxChars: args.maxChars ?? 20_000 }, 20_000);
      return withFooter(session, ctx, r, tab.id);
    },

    async find(session, args, ctx) {
      const tab = await pageTab(session, args, ctx, { fallback: true });
      const r = await page(tab, session, ctx, 'find', { query: args.query, selector: args.selector, limit: args.limit ?? 10 });
      return withFooter(session, ctx, r, tab.id);
    },

    async get_text(session, args, ctx) {
      const tab = await pageTab(session, args, ctx, { fallback: true });
      const r = await page(tab, session, ctx, 'text', { ref: args.ref, links: args.links, offset: args.offset ?? 0, maxChars: args.maxChars ?? 15_000 }, 20_000);
      return withFooter(session, ctx, r, tab.id);
    },

    async click(session, args, ctx) {
      const tab = await pageTab(session, args, ctx);
      const a = { ref: args.ref, button: args.button, clickCount: args.clickCount, modifiers: args.modifiers };
      if (!args.ref && typeof args.x === 'number' && typeof args.y === 'number') Object.assign(a, toCssPoint(tab.id, args.x, args.y));
      return withFooter(session, ctx, await act(session, ctx, tab, 'click', a), undefined);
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
      return withFooter(session, ctx, await act(session, ctx, tab, 'keys', { keys: args.keys, ref: args.ref, repeat: args.repeat ?? 1 }), undefined);
    },

    async scroll(session, args, ctx) {
      const tab = await pageTab(session, args, ctx);
      return withFooter(session, ctx, await page(tab, session, ctx, 'scroll', { ref: args.ref, direction: args.direction, amount: args.amount }), tab.id);
    },

    async wait_for(session, args, ctx) {
      const hasCondition = args.text || args.textGone || args.selector || args.ref;
      if (!hasCondition) {
        const seconds = Math.min(Math.max(Number(args.seconds ?? 1), 0), 30);
        await sleep(seconds * 1000);
        return { text: `Waited ${seconds} s.` };
      }
      if (args.seconds) await sleep(Math.min(args.seconds, 30) * 1000);
      const timeout = Math.min(Math.max(Number(args.timeout ?? 10), 0.5), 60);
      const deadline = Date.now() + timeout * 1000;
      for (let attempt = 0; attempt < 4; attempt++) {
        const tab = await pageTab(session, args, ctx, { fallback: true });
        const remaining = Math.max(0.5, (deadline - Date.now()) / 1000);
        const watcher = watchActivity(tab.id);
        try {
          const call = page(tab, session, ctx, 'wait', { text: args.text, textGone: args.textGone, selector: args.selector, ref: args.ref, state: args.state, timeout: remaining }, remaining * 1000 + 5000);
          call.catch(() => {});
          // If the page navigates, the old document never answers: continue on the new one.
          const navigated = watcher.loadingStarted.then(() => ({ navigated: true }));
          const r = await Promise.race([call, navigated]);
          if (!r.navigated) return withFooter(session, ctx, r, tab.id);
        } catch (err) {
          if (err.code !== 'NAVIGATED' || Date.now() > deadline) throw err;
        } finally {
          watcher.stop();
        }
        if (Date.now() > deadline) break;
        await waitForComplete(tab.id, Math.max(500, deadline - Date.now()));
      }
      throw new ToolError(`Timed out after ${timeout} s; the page navigated while waiting and the condition was not met.`);
    },

    async screenshot(session, args, ctx) {
      const tab = await pageTab(session, args, ctx, { fallback: true, show: true });
      const r = await captureTab(tab, { ref: args.ref, format: args.format, quality: args.quality });
      return withFooter(session, ctx, r, tab.id);
    },
  };

  return {
    async run(sessionInfo, name, args = {}) {
      const fn = tools[name];
      if (!fn) throw new ToolError(`Unknown tool ${name}. Update the extension and server to the same version.`);
      const session = state.session(sessionInfo);
      const input = args ?? {};
      const ctx = { name, text: activityText(name, input), begun: [], touched: [], adopted: false };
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
