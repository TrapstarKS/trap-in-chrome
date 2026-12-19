// The page indicator in content.js, run against a minimal fake DOM.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const code = fs.readFileSync(path.join(root, 'extension', 'src', 'content.js'), 'utf8');

class Style {
  constructor() {
    this.map = new Map();
  }
  setProperty(k, v, priority) {
    this.map.set(k, { v: String(v), priority });
  }
  getPropertyValue(k) {
    return this.map.get(k)?.v ?? '';
  }
}

function createDom() {
  const doc = {};
  class Node {
    constructor(tag) {
      this.localName = tag;
      this.children = [];
      this.parent = null;
      this.listeners = {};
      this.style = new Style();
      this.dataset = {};
      this.attrs = {};
      this.text = '';
      this.className = '';
    }
    append(...nodes) {
      for (const n of nodes) {
        n.parent?.removeChild(n);
        n.parent = this;
        this.children.push(n);
      }
    }
    removeChild(n) {
      this.children = this.children.filter((c) => c !== n);
      n.parent = null;
    }
    remove() {
      this.parent?.removeChild(this);
    }
    get isConnected() {
      for (let n = this; n; n = n.parent ?? n.host) if (n === doc.documentElement) return true;
      return false;
    }
    attachShadow({ mode }) {
      const shadow = new Node('#shadow-root');
      shadow.host = this;
      shadow.mode = mode;
      shadow.adoptedStyleSheets = [];
      this.shadowForTest = shadow;
      return shadow;
    }
    addEventListener(type, fn) {
      (this.listeners[type] ??= []).push(fn);
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
    }
    getAttribute(k) {
      return this.attrs[k] ?? null;
    }
    set textContent(v) {
      this.text = String(v);
      this.children = [];
    }
    get textContent() {
      return this.text + this.children.map((c) => c.textContent).join('');
    }
    getBoundingClientRect() {
      return { x: 10, y: 500, width: 300, height: 44 };
    }
    /** Dispatches an event that bubbles to the shadow host and the document. */
    dispatch(type, { isTrusted }) {
      const ev = { type, isTrusted, stopped: false, stopPropagation() { this.stopped = true; } };
      for (let n = this; n && !ev.stopped; n = n.parent ?? n.host) for (const fn of n.listeners[type] ?? []) fn(ev);
      return ev;
    }
    find(className) {
      if (this.className.split(' ').includes(className)) return this;
      for (const c of this.children) {
        const hit = c.find?.(className);
        if (hit) return hit;
      }
      return null;
    }
  }
  doc.documentElement = new Node('html');
  doc.createElement = (tag) => new Node(tag);
  doc.createElementNS = (_ns, tag) => new Node(tag);
  doc.createTextNode = (t) => {
    const n = new Node('#text');
    n.text = t;
    return n;
  };
  return doc;
}

function load() {
  const document = createDom();
  const sent = [];
  const sandbox = {
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    document,
    innerWidth: 1200,
    innerHeight: 800,
    devicePixelRatio: 2,
    scrollX: 0,
    scrollY: 0,
    location: new URL('https://example.com/page'),
    requestAnimationFrame: (fn) => setTimeout(fn, 1),
    getComputedStyle: () => ({ position: 'absolute' }),
    CSSStyleSheet: class {
      replaceSync(css) {
        this.css = css;
      }
    },
    chrome: { runtime: { sendMessage: async (m) => void sent.push(m) } },
    setTimeout: (fn, ms) => {
      const t = setTimeout(() => {
        pageTimers.delete(t);
        fn();
      }, ms);
      pageTimers.add(t);
      return t;
    },
    clearTimeout: (t) => {
      pageTimers.delete(t);
      clearTimeout(t);
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  const agent = sandbox.__trapInChrome;
  const host = () => document.documentElement.children.find((c) => c.localName === 'trap-in-chrome-indicator');
  const part = (name) => host()?.shadowForTest.find(name);
  return { agent, sent, document, host, part };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Timers the page agent left behind (indicator time-to-live) would keep the test process alive.
const pageTimers = new Set();
afterEach(() => {
  for (const t of pageTimers) clearTimeout(t);
  pageTimers.clear();
});

test('page commands show the client name the MCP client reported', async () => {
  const { agent, host } = load();
  await agent.run('ping', { indicator: { client: 'Gemini CLI', action: 'Reading the page' } });
  const s = await agent.run('indicatorState');
  assert.equal(s.shown, true);
  assert.equal(s.client, 'Gemini CLI');
  assert.equal(s.action, 'Reading the page');
  assert.equal(s.state, 'busy');
  assert.equal(s.styles, 'sheet', 'styles come from a constructed sheet, unaffected by page CSP');
  assert.equal(host().shadowForTest.mode, 'closed');
  assert.equal(host().style.map.get('pointer-events').v, 'none', 'the overlay lets clicks through');
  assert.equal(host().style.map.get('pointer-events').priority, 'important');
  assert.equal(host().attrs['aria-label'], undefined, 'nothing about the agent is exposed in the light DOM');
});

test('Stop ignores clicks from page scripts and pauses on a real click', async () => {
  const { agent, sent, part } = load();
  await agent.run('indicator', { state: 'busy', client: 'Codex', action: 'Clicking “Buy”' });
  const stop = part('stop');
  const scripted = stop.dispatch('click', { isTrusted: false });
  assert.equal(sent.length, 0, 'untrusted click does nothing');
  assert.equal((await agent.run('indicatorState')).state, 'busy');
  assert.equal(scripted.stopped, true, 'page handlers never see indicator clicks');
  stop.dispatch('click', { isTrusted: true });
  await sleep(1);
  assert.equal(JSON.stringify(sent), JSON.stringify([{ type: 'user_stop' }]));
  const s = await agent.run('indicatorState');
  assert.equal(s.state, 'stopped');
  assert.equal(s.stop, null, 'Stop is replaced by the paused message');
  assert.match(s.action, /paused/i);
  // Updates already on their way, and the pause hiding every indicator, keep the confirmation.
  await agent.run('indicator', { state: 'busy', client: 'Codex', action: 'Typing' });
  await agent.run('indicator', { state: 'idle', client: 'Codex', action: 'Waiting' });
  await agent.run('indicator', { state: 'hidden' });
  const kept = await agent.run('indicatorState');
  assert.equal(kept.state, 'stopped');
  assert.equal(kept.shown, true);
});

test('a running wait ends when the user presses Stop', async () => {
  const { agent, part, document } = load();
  document.body = document.createElement('body');
  document.documentElement.append(document.body);
  Object.defineProperty(document.body, 'innerText', { get: () => 'nothing here' });
  document.querySelectorAll = () => [];
  const waiting = agent.run('wait', { text: 'never appears', timeout: 10, indicator: { client: 'Codex', action: 'Waiting' } });
  await sleep(30);
  part('stop').dispatch('click', { isTrusted: true });
  const r = await waiting;
  assert.match(r.error ?? '', /paused all agents/);
});

test('a running wait ends when agents are paused from the toolbar', async () => {
  const { agent, document } = load();
  document.body = document.createElement('body');
  document.documentElement.append(document.body);
  Object.defineProperty(document.body, 'innerText', { get: () => 'nothing here' });
  document.querySelectorAll = () => [];
  const waiting = agent.run('wait', { text: 'never appears', timeout: 10, indicator: { client: 'Codex', action: 'Waiting' } });
  await sleep(30);
  await agent.run('indicator', { state: 'hidden', paused: true });
  const r = await waiting;
  assert.match(r.error ?? '', /paused all agents/);
  assert.equal((await agent.run('indicatorState')).shown, false);
});

test('screenshots hide the indicator and restore it afterwards', async () => {
  const { agent, host } = load();
  await agent.run('indicator', { state: 'busy', client: 'Codex', action: 'Taking a screenshot' });
  const vp = await agent.run('viewport', { hideIndicator: true });
  assert.equal(vp.width, 1200);
  assert.equal(host().style.getPropertyValue('display'), 'none');
  assert.equal((await agent.run('indicatorState')).shown, false);
  // An update during the capture keeps it hidden.
  await agent.run('indicator', { state: 'busy', client: 'Codex', action: 'Still capturing' });
  assert.equal(host().style.getPropertyValue('display'), 'none');
  await agent.run('viewport', { hideIndicator: false });
  assert.equal((await agent.run('indicatorState')).shown, true);
});

test('the indicator clears itself after idle and on request', async () => {
  const { agent, host } = load();
  await agent.run('indicator', { state: 'idle', client: 'Codex', action: 'Waiting for the next step', ttlMs: 30 });
  assert.equal((await agent.run('indicatorState')).state, 'idle');
  await sleep(60);
  assert.equal(host(), undefined, 'removed after its time to live');
  await agent.run('indicator', { state: 'busy', client: 'Codex', action: 'Reading' });
  assert.ok(host());
  await agent.run('indicator', { state: 'hidden' });
  assert.equal(host(), undefined);
});

test('the client name is plain text and length-limited', async () => {
  const { agent, part } = load();
  await agent.run('indicator', { state: 'busy', client: '<img src=x onerror=alert(1)> '.repeat(5), action: 'x' });
  const who = part('who');
  assert.equal(who.children.length, 0, 'set with textContent, never parsed as HTML');
  assert.ok(who.textContent.length <= 48);
});
