/**
 * A small in-memory WebExtension API for unit tests of the background modules.
 * Windows, tabs, storage and scripting behave like the browser's in the ways the
 * extension relies on. Page commands are answered by a fake page agent that records them.
 */

function event() {
  const set = new Set();
  return {
    addListener: (fn) => set.add(fn),
    removeListener: (fn) => set.delete(fn),
    hasListener: (fn) => set.has(fn),
    emit: (...args) => {
      for (const fn of [...set]) fn(...args);
    },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

export function createFakeBrowser() {
  const windows = new Map();
  const tabs = new Map();
  const injected = new Set();
  const local = {};
  const session = {};
  let nextTab = 100;
  let nextWindow = 1;
  let focusedWindow = null;
  const log = { agent: [], scripts: [], created: [], removed: [], windowsCreated: [], updated: [], badges: new Map() };
  // agent: optional (cmd, args, tab) => result, or undefined for the default.
  // loaded: optional (tab) => void, called when a simulated load completes (late redirects).
  const hooks = { agent: null, loaded: null };

  const clone = (v) => (v === undefined ? v : structuredClone(v));
  const pick = (store, keys) => {
    if (keys == null) return clone(store);
    const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
    const out = {};
    for (const k of list) if (k in store) out[k] = clone(store[k]);
    return out;
  };

  const tabView = (t) => ({ ...t });

  /** Simulates loading `url` in tab `t`: status loading, then complete. */
  function load(t, url) {
    t.url = url;
    t.title = titleFor(url);
    t.status = 'loading';
    injected.delete(t.id);
    setTimeout(() => {
      api.tabs.onUpdated.emit(t.id, { status: 'loading', url }, tabView(t));
      setTimeout(() => {
        if (!tabs.has(t.id)) return;
        t.status = 'complete';
        api.tabs.onUpdated.emit(t.id, { status: 'complete' }, tabView(t));
        hooks.loaded?.(t);
      }, 5);
    }, 1);
  }

  function titleFor(url) {
    try {
      const u = new URL(url);
      return u.protocol.startsWith('http') ? `Page ${u.host}${u.pathname}` : url;
    } catch {
      return url;
    }
  }

  /** The page agent answering commands from the background. */
  function agentFor(tabId) {
    return {
      supportsDialogs: true,
      run(cmd, args = {}) {
        const t = tabs.get(tabId);
        log.agent.push({ tabId, cmd, args: clone(args) });
        const hooked = hooks.agent?.(cmd, args, t);
        if (hooked !== undefined) return hooked;
        if (cmd === 'snapshot') return { text: `Outline of ${t.url}` };
        if (cmd === 'text') return { text: `Text of ${t.url}` };
        if (cmd === 'find') return { text: 'Found 1 element' };
        if (cmd === 'click') return { text: 'Clicked button "Go".' };
        if (cmd === 'type') return { text: 'Typed.' };
        if (cmd === 'wait') return { text: 'Condition met after 0.1 s.' };
        if (cmd === 'viewport') return { width: 1000, height: 800, dpr: 1, scrollX: 0, scrollY: 0, url: t.url, title: t.title };
        return {};
      },
    };
  }

  const api = {
    runtime: {
      id: 'test-extension',
      getManifest: () => ({ version: '0.6.0' }),
      getURL: (p = '') => `chrome-extension://test-extension/${p}`,
      onMessage: event(),
      onInstalled: event(),
      onStartup: event(),
    },
    storage: {
      local: {
        get: async (keys) => pick(local, keys),
        set: async (items) => void Object.assign(local, clone(items)),
        remove: async (keys) => {
          for (const k of [].concat(keys)) delete local[k];
        },
      },
      session: {
        get: async (keys) => pick(session, keys),
        set: async (items) => void Object.assign(session, clone(items)),
      },
    },
    action: {
      setBadgeText: async ({ tabId, text }) => void log.badges.set(tabId ?? 'global', text),
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {},
    },
    windows: {
      onRemoved: event(),
      get: async (id) => {
        const w = windows.get(id);
        if (!w) throw new Error(`No window with id: ${id}.`);
        return { ...w };
      },
      getAll: async ({ windowTypes } = {}) => [...windows.values()].filter((w) => !windowTypes || windowTypes.includes(w.type)).map((w) => ({ ...w })),
      getLastFocused: async ({ windowTypes } = {}) => {
        const list = [...windows.values()].filter((w) => !windowTypes || windowTypes.includes(w.type));
        const w = list.find((x) => x.id === focusedWindow) ?? list.at(-1);
        if (!w) throw new Error('No window');
        return { ...w };
      },
      create: async ({ url, type = 'normal' } = {}) => {
        const w = fake.addWindow({ type });
        log.windowsCreated.push({ id: w.id, url, type });
        const t = fake.addTab(w.id, { url: 'about:blank', active: true });
        if (url) load(t, url);
        return { ...w, tabs: [tabView(t)] };
      },
      remove: async (id) => {
        windows.delete(id);
        for (const t of [...tabs.values()]) if (t.windowId === id) tabs.delete(t.id);
        api.windows.onRemoved.emit(id);
      },
      update: async (id, props) => ({ ...windows.get(id), ...props }),
    },
    tabs: {
      onUpdated: event(),
      onRemoved: event(),
      onCreated: event(),
      onActivated: event(),
      get: async (id) => {
        const t = tabs.get(id);
        if (!t) throw new Error(`No tab with id: ${id}.`);
        return tabView(t);
      },
      query: async (q = {}) =>
        [...tabs.values()]
          .filter((t) => (q.active === undefined || t.active === q.active) && (q.windowId === undefined || t.windowId === q.windowId))
          .filter((t) => q.windowType === undefined || windows.get(t.windowId)?.type === q.windowType)
          .map(tabView),
      create: async ({ windowId, url = 'about:blank', active = true, openerTabId }) => {
        const t = fake.addTab(windowId, { url: 'about:blank', active, openerTabId });
        log.created.push(t.id);
        api.tabs.onCreated.emit(tabView(t));
        if (url !== 'about:blank') load(t, url);
        return tabView(t);
      },
      update: async (id, props) => {
        const t = tabs.get(id);
        if (!t) throw new Error(`No tab with id: ${id}.`);
        log.updated.push({ id, ...props });
        if (props.active) {
          for (const o of tabs.values()) if (o.windowId === t.windowId) o.active = o.id === id;
        }
        if (props.url) load(t, props.url);
        return tabView(t);
      },
      remove: async (id) => {
        if (!tabs.has(id)) throw new Error(`No tab with id: ${id}.`);
        tabs.delete(id);
        log.removed.push(id);
        api.tabs.onRemoved.emit(id, {});
      },
      reload: async (id) => {
        const t = tabs.get(id);
        t.discarded = false;
        load(t, t.url);
      },
      goBack: async () => {
        throw new Error('Cannot find a next page in history.');
      },
      goForward: async () => {
        throw new Error('Cannot find a next page in history.');
      },
      captureVisibleTab: async () => 'data:image/png;base64,',
    },
    scripting: {
      executeScript: async ({ target, func, args = [], files }) => {
        const t = tabs.get(target.tabId);
        if (!t) throw new Error(`No tab with id: ${target.tabId}`);
        log.scripts.push({ tabId: t.id, url: t.url, files: files ?? null, func: func?.name ?? null });
        if (!/^https?:/.test(t.url)) throw new Error('Cannot access contents of the page.');
        if (files) {
          injected.add(t.id);
          return [{ result: undefined }];
        }
        await tick();
        const saved = { location: globalThis.location, agent: globalThis.__trapInChrome };
        globalThis.location = new URL(t.url);
        globalThis.__trapInChrome = injected.has(t.id) ? agentFor(t.id) : undefined;
        try {
          return [{ result: await func(...args) }];
        } finally {
          globalThis.location = saved.location;
          globalThis.__trapInChrome = saved.agent;
        }
      },
    },
  };

  const fake = {
    api,
    log,
    hooks,
    windows,
    tabs,
    local,
    addWindow({ type = 'normal', incognito = false, focused = true } = {}) {
      const w = { id: nextWindow++, type, incognito, focused, state: 'normal' };
      windows.set(w.id, w);
      if (focused) focusedWindow = w.id;
      return w;
    },
    addTab(windowId, { url = 'about:blank', title, active = false, discarded = false, openerTabId } = {}) {
      const w = windows.get(windowId);
      if (active) for (const o of tabs.values()) if (o.windowId === windowId) o.active = false;
      const index = [...tabs.values()].filter((t) => t.windowId === windowId).length;
      const t = {
        id: nextTab++,
        windowId,
        index,
        url,
        title: title ?? titleFor(url),
        active,
        status: 'complete',
        incognito: Boolean(w?.incognito),
        discarded,
        openerTabId,
      };
      tabs.set(t.id, t);
      return t;
    },
    focus(windowId) {
      focusedWindow = windowId;
    },
    agentCommands(tabId) {
      return log.agent.filter((c) => tabId === undefined || c.tabId === tabId);
    },
  };
  return fake;
}
