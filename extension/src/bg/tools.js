import { ext, sleep, ToolError } from '../lib/ext.js';
import { isWebUrl, normalizeUrl, PolicyError } from '../lib/policy.js';
import { captureTab, forgetGeometry, toCssPoint } from './capture.js';
import { runInPage } from './page.js';
import { getSettings } from './store.js';
import { footer, getTab, groupTab, openAgentTab, tabLine, waitForComplete, waitForNavigation, watchActivity } from './tabs.js';

/** Implements every browser tool for one agent session. */
export function createTools({ state, sites }) {
  const url = (input) => {
    try {
      return normalizeUrl(input);
    } catch (err) {
      if (err instanceof PolicyError) throw new ToolError(err.message);
      throw err;
    }
  };

  /** Resolves the tab a page tool acts on and checks scope and site consent. */
  async function pageTab(session, args) {
    const tabId = args.tabId ?? session.currentTabId;
    if (tabId == null) throw new ToolError('No current tab. Use tab_open or navigate first.');
    if (!state.scopeOf(session.id, tabId)) {
      throw new ToolError(`Tab ${tabId} is not available to this session. Use tabs_list to see usable tabs; the user can share other tabs from the extension popup.`);
    }
    let tab;
    try {
      tab = await getTab(tabId);
    } catch (err) {
      state.removeTab(tabId);
      throw err;
    }
    if (tab.status === 'loading') {
      await waitForComplete(tab.id, 10_000);
      tab = await getTab(tabId);
    }
    if (!isWebUrl(tab.url)) {
      throw new ToolError(`Tab ${tabId} shows ${tab.url || 'an empty page'}. Only http(s) pages can be used; navigate to a website first.`);
    }
    await sites.ensureAllowed(session, tab.url);
    if (!state.scopeOf(session.id, tabId)) throw new ToolError('Tab access was revoked.');
    if (args.tabId != null && session.currentTabId !== tabId) {
      session.currentTabId = tabId;
      state.save();
    }
    return tab;
  }

  const page = (tab, session, cmd, args, timeoutMs) => runInPage(tab, cmd, { ...args, session: session.label }, timeoutMs);

  async function reportNavigation(session, tabId, seen, before) {
    const parts = [];
    const tab = await ext.tabs.get(tabId).catch(() => null);
    if (tab && before && tab.url !== before.url) {
      parts.push(seen.loading ? `The page navigated to ${tab.url}.` : `The URL changed to ${tab.url}.`);
      if (isWebUrl(tab.url)) {
        const decision = await sites.decision(tab.url);
        if (decision !== 'allowed') parts.push('The new site needs the user\'s approval before it can be read; the next page tool will ask.');
      }
    }
    for (const id of seen.newTabs) {
      const t = await ext.tabs.get(id).catch(() => null);
      if (!t) continue;
      if (!state.scopeOf(session.id, id)) {
        state.addTab(session, id);
        await groupTab(state, session, id);
      }
      session.currentTabId = id;
      state.save();
      parts.push(`It opened tab ${id} (${t.pendingUrl || t.url || 'loading'}), which is now the current tab.`);
    }
    return parts.length ? ` ${parts.join(' ')}` : '';
  }

  /** Runs an action that may navigate or open tabs, then reports what happened. */
  async function act(session, tab, cmd, args, timeoutMs) {
    const watcher = watchActivity(tab.id);
    let result;
    try {
      // A page that unloads mid-action never answers; treat a started navigation as completion.
      const call = page(tab, session, cmd, args, timeoutMs);
      call.catch(() => {});
      const verbs = { click: 'Clicked', type: 'Typed the text', fill: 'Filled the fields', keys: `Pressed ${args.keys}` };
      const navigated = watcher.loadingStarted.then(() => sleep(1500)).then(() => ({ text: `${verbs[cmd] ?? 'Done'}; the page started navigating.` }));
      result = await Promise.race([call, navigated]);
    } catch (err) {
      watcher.stop();
      if (err.code === 'NAVIGATED') {
        const seen = await watchActivity(tab.id).settle(200);
        return { text: `The action ran and the page navigated.${await reportNavigation(session, tab.id, seen, tab)}` };
      }
      throw err;
    }
    let extra = '';
    if (result.openUrl) {
      const target = url(result.openUrl);
      await sites.ensureAllowed(session, target);
      const placement = (await getSettings()).tabPlacement;
      const opened = await openAgentTab(state, session, target, { placement, openerTabId: tab.id });
      await waitForComplete(opened.id, 20_000, { expectWeb: true });
      extra = ` The link opened in new tab ${opened.id}, which is now the current tab.`;
    }
    const seen = await watcher.settle();
    return { text: `${result.text}${extra}${await reportNavigation(session, tab.id, seen, tab)}` };
  }

  async function withFooter(session, result, tabId) {
    const tab = await ext.tabs.get(tabId ?? session.currentTabId).catch(() => null);
    return { ...result, text: `${result.text}${footer(tab)}` };
  }

  async function finishNavigation(session, tabId, timedOut) {
    const tab = await getTab(tabId);
    let text = timedOut ? `Still loading ${tab.url || tab.pendingUrl} after 25 s.` : `Loaded ${tab.url}.`;
    if (isWebUrl(tab.url)) {
      try {
        await sites.ensureAllowed(session, tab.url);
      } catch (err) {
        text += ` However: ${err.message}`;
        return { text: `${text}${footer(tab)}`, isError: true };
      }
    }
    return { text: `${text} Title: ${JSON.stringify(tab.title || '')}.${footer(tab)}` };
  }

  const tools = {
    async status(session) {
      return tools.tabs_list(session);
    },

    async tabs_list(session) {
      const ids = [...new Set([...(state.sessions[session.id]?.tabIds ?? []), ...state.shared])];
      const lines = [];
      for (const id of ids) {
        const tab = await ext.tabs.get(id).catch(() => null);
        if (!tab) {
          state.removeTab(id);
          continue;
        }
        lines.push(tabLine(tab, { current: id === session.currentTabId, scope: state.scopeOf(session.id, id) }));
      }
      if (!lines.length) return { text: `No tabs for ${session.label} yet. Use tab_open or navigate.` };
      return { text: `Tabs for ${session.label} (* = current):\n${lines.join('\n')}` };
    },

    async tab_open(session, args) {
      const target = args.url ? url(args.url) : 'about:blank';
      if (args.url) await sites.ensureAllowed(session, target);
      const placement = (await getSettings()).tabPlacement;
      const tab = await openAgentTab(state, session, target, { background: args.background === true, placement });
      if (!args.url) return { text: `Opened empty tab ${tab.id}; it is now the current tab. Use navigate to load a page.` };
      const { timedOut } = await waitForComplete(tab.id, 25_000, { expectWeb: true });
      const r = await finishNavigation(session, tab.id, timedOut);
      return { ...r, text: `Opened tab ${tab.id}. ${r.text}` };
    },

    async tab_select(session, args) {
      const tabId = args.tabId;
      if (!state.scopeOf(session.id, tabId)) throw new ToolError(`Tab ${tabId} is not available to this session. Call tabs_list.`);
      const tab = await getTab(tabId);
      session.currentTabId = tabId;
      state.save();
      if (args.focus !== false) await ext.tabs.update(tabId, { active: true });
      return { text: `Tab ${tabId} is now the current tab.${footer(tab)}` };
    },

    async tab_close(session, args) {
      const tabId = args.tabId ?? session.currentTabId;
      if (tabId == null) throw new ToolError('No current tab to close.');
      const scope = state.scopeOf(session.id, tabId);
      if (!scope) throw new ToolError(`Tab ${tabId} is not available to this session.`);
      if (scope === 'shared') {
        state.share(tabId, false);
        if (session.currentTabId === tabId) session.currentTabId = state.sessions[session.id]?.tabIds.at(-1) ?? null;
        state.save();
        return { text: `Stopped using shared tab ${tabId}. It stays open for the user.` };
      }
      await ext.tabs.remove(tabId).catch(() => {});
      state.removeTab(tabId);
      forgetGeometry(tabId);
      const next = session.currentTabId;
      return { text: `Closed tab ${tabId}.${next != null ? ` Current tab is now ${next}.` : ' No tabs left; use tab_open to start again.'}` };
    },

    async navigate(session, args) {
      if (!args.url && !args.action) throw new ToolError('Pass url, or action back, forward or reload.');
      if (args.tabId != null && !state.scopeOf(session.id, args.tabId)) {
        throw new ToolError(`Tab ${args.tabId} is not available to this session. Call tabs_list, or omit tabId.`);
      }
      let tabId = args.tabId ?? session.currentTabId;
      if (tabId != null && !state.scopeOf(session.id, tabId)) tabId = null;
      if (tabId != null && !(await ext.tabs.get(tabId).catch(() => null))) {
        state.removeTab(tabId);
        tabId = null;
      }
      if (args.action) {
        if (tabId == null) throw new ToolError('No current tab. Use tab_open first.');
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
      if (tabId == null) return tools.tab_open(session, { url: target });
      await sites.ensureAllowed(session, target);
      const nav = waitForNavigation(tabId);
      await ext.tabs.update(tabId, { url: target });
      const { timedOut } = await nav.promise;
      session.currentTabId = tabId;
      state.save();
      forgetGeometry(tabId);
      return finishNavigation(session, tabId, timedOut);
    },

    async read_page(session, args) {
      const tab = await pageTab(session, args);
      const r = await page(tab, session, 'snapshot', { ref: args.ref, filter: args.filter, maxChars: args.maxChars ?? 20_000 }, 20_000);
      return withFooter(session, r, tab.id);
    },

    async find(session, args) {
      const tab = await pageTab(session, args);
      const r = await page(tab, session, 'find', { query: args.query, selector: args.selector, limit: args.limit ?? 10 });
      return withFooter(session, r, tab.id);
    },

    async get_text(session, args) {
      const tab = await pageTab(session, args);
      const r = await page(tab, session, 'text', { ref: args.ref, links: args.links, offset: args.offset ?? 0, maxChars: args.maxChars ?? 15_000 }, 20_000);
      return withFooter(session, r, tab.id);
    },

    async click(session, args) {
      const tab = await pageTab(session, args);
      const a = { ref: args.ref, button: args.button, clickCount: args.clickCount, modifiers: args.modifiers };
      if (!args.ref && typeof args.x === 'number' && typeof args.y === 'number') Object.assign(a, toCssPoint(tab.id, args.x, args.y));
      return withFooter(session, await act(session, tab, 'click', a), undefined);
    },

    async hover(session, args) {
      const tab = await pageTab(session, args);
      const a = { ref: args.ref };
      if (!args.ref && typeof args.x === 'number' && typeof args.y === 'number') Object.assign(a, toCssPoint(tab.id, args.x, args.y));
      return withFooter(session, await page(tab, session, 'hover', a), tab.id);
    },

    async type_text(session, args) {
      const tab = await pageTab(session, args);
      return withFooter(session, await act(session, tab, 'type', { ref: args.ref, text: args.text, mode: args.mode, submit: args.submit }), undefined);
    },

    async fill_form(session, args) {
      const tab = await pageTab(session, args);
      return withFooter(session, await act(session, tab, 'fill', { fields: args.fields }), undefined);
    },

    async press_key(session, args) {
      const tab = await pageTab(session, args);
      return withFooter(session, await act(session, tab, 'keys', { keys: args.keys, ref: args.ref, repeat: args.repeat ?? 1 }), undefined);
    },

    async scroll(session, args) {
      const tab = await pageTab(session, args);
      return withFooter(session, await page(tab, session, 'scroll', { ref: args.ref, direction: args.direction, amount: args.amount }), tab.id);
    },

    async wait_for(session, args) {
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
        const tab = await pageTab(session, args);
        const remaining = Math.max(0.5, (deadline - Date.now()) / 1000);
        const watcher = watchActivity(tab.id);
        try {
          const call = page(tab, session, 'wait', { text: args.text, textGone: args.textGone, selector: args.selector, ref: args.ref, state: args.state, timeout: remaining }, remaining * 1000 + 5000);
          call.catch(() => {});
          // If the page navigates, the old document never answers: continue on the new one.
          const navigated = watcher.loadingStarted.then(() => ({ navigated: true }));
          const r = await Promise.race([call, navigated]);
          if (!r.navigated) return withFooter(session, r, tab.id);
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

    async screenshot(session, args) {
      const tab = await pageTab(session, args);
      const r = await captureTab(tab, { ref: args.ref, format: args.format, quality: args.quality });
      return withFooter(session, r, tab.id);
    },
  };

  return {
    async run(sessionInfo, name, args = {}) {
      const fn = tools[name];
      if (!fn) throw new ToolError(`Unknown tool ${name}. Update the extension and server to the same version.`);
      const session = state.session(sessionInfo);
      return fn(session, args ?? {});
    },
  };
}
