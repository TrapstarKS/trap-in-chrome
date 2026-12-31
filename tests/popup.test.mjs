import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const html = readFileSync(new URL('../extension/src/ui/popup.html', import.meta.url), 'utf8');
const browser = { tabs: { query: async () => [{ id: 42 }] }, runtime: {} };

// Run the real popup and messaging modules with just the DOM operations used by the popup.
class Element {
  value = '';
  textContent = '';
  children = [];
  dataset = {};
  attrs = {};
  handlers = {};
  addEventListener(type, handler) { this.handlers[type] = handler; }
  fire(type, data) { return this.handlers[type]({ target: this, preventDefault() {}, ...data }); }
  setAttribute(name, value) { this.attrs[name] = value; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  querySelector(selector) { return this[selector] ??= new Element(); }
  focus() { document.activeElement = this; }
  setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
  select() { this.focus(); this.setSelectionRange(0, this.value.length); }
}

async function popup(t, paired = false) {
  const nodes = Object.fromEntries(Array.from(html.matchAll(/\bid="([^"]+)"/g), ([, id]) => [id, new Element()]));
  const el = (id) => nodes[id];
  const state = {
    paired, status: paired ? 'connected' : 'unpaired', paused: false, message: '', pending: [],
    access: { tabScope: 'all', siteMode: 'all', blocked: 0 },
    sessions: paired ? [{ id: 'one', label: 'Test app', tabs: 1 }] : [],
    tab: { web: true, regular: true, url: 'https://example.org/path', origin: 'https://example.org', display: 'example.org', site: 'all' },
  };
  const handlers = {
    get_state: () => structuredClone(state),
    set_paused: ({ paused }) => { state.paused = paused; },
  };
  const sent = [];
  browser.runtime.sendMessage = async (message) => {
    sent.push(message);
    return { ok: true, result: await handlers[message.type](message) };
  };
  globalThis.browser = browser;
  globalThis.document = { getElementById: el, createElement: () => new Element(), body: new Element() };
  t.after(() => {
    delete globalThis.browser;
    delete globalThis.document;
  });
  let poll;
  t.mock.method(globalThis, 'setInterval', (callback) => { poll = callback; });
  await import(`../extension/src/ui/popup.js?${encodeURIComponent(t.name)}`);
  const paste = (text) => el('code').fire('paste', { clipboardData: { getData: () => text } });
  return { el, state, handlers, sent, poll, paste };
}

test('pasting a reply extracts exactly one code and still requires explicit submission', async (t) => {
  const { el, sent, paste } = await popup(t);
  const code = el('code');
  assert.equal(el('access').hidden, false);
  assert.equal(el('access-title').textContent, 'Full access');
  for (const text of ['Pairing code:  xxxx-xxxx\n', 'Enter the code XXXX‑XXXX (valid for 10 min).', 'xxxxxxxx', 'XXXX XXXX']) {
    paste(text);
    assert.equal(code.value, 'XXXX-XXXX');
    assert.equal(code.attrs['aria-invalid'], 'false');
  }
  for (const text of ['K7QM-3XPA or ABCD-2345', 'Pairing code: ILO1-2345', 'No code here.']) {
    paste(text);
    assert.equal(code.value, '');
    assert.equal(code.attrs['aria-invalid'], 'true');
    assert.match(el('pair-error').textContent, /one pairing code/);
    await el('pair-form').fire('submit');
  }
  assert.deepEqual(sent.map((m) => m.type), ['get_state']);
});

test('editing preserves the caret, handles pairing errors and prevents duplicate attempts', async (t) => {
  const { el, state, handlers, sent, poll, paste } = await popup(t);
  const code = el('code');
  code.value = 'ApCD-2345';
  code.selectionStart = 2;
  code.fire('input');
  assert.equal(code.value, 'APCD-2345');
  assert.equal(code.selectionStart, 2);
  handlers.pair = () => {
    state.message = 'Unpaired';
    throw new Error('Code expired');
  };
  await el('pair-form').fire('submit');
  await poll();
  assert.equal(el('pair-error').textContent, 'Code expired');
  assert.equal(code.selectionEnd, code.value.length);
  paste('Pairing code: k7qm-3xpa');
  assert.equal(el('pair-error').textContent, '');
  const gate = Promise.withResolvers();
  handlers.pair = () => gate.promise;
  const pairing = el('pair-form').fire('submit');
  assert.equal(el('pair-button').disabled, true);
  await el('pair-form').fire('submit');
  assert.deepEqual(sent.filter((m) => m.type === 'pair').map((m) => m.code), ['APCD2345', 'K7QM3XPA']);
  Object.assign(state, { paired: true, status: 'connected', message: '' });
  gate.resolve();
  await pairing;
  assert.equal(el('pair').hidden, true);
  assert.equal(el('chip-text').textContent, 'Connected');
  assert.equal(code.value, '');
});

test('a stale poll cannot undo Pause and a transient error recovers on unchanged state', async (t) => {
  const { el, state, handlers, poll } = await popup(t, true);
  const row = el('sessions').children[0];
  const read = handlers.get_state;
  const previous = read();
  const gate = Promise.withResolvers();
  handlers.get_state = () => gate.promise;
  const stale = poll();
  handlers.get_state = read;
  await el('pause').fire('click');
  gate.resolve(previous);
  await stale;
  assert.equal(state.paused, true);
  assert.equal(el('pause').attrs['aria-checked'], 'false');
  handlers.get_state = () => { throw new Error('Background unavailable'); };
  await poll();
  assert.match(el('status-error').textContent, /unavailable/);
  handlers.get_state = read;
  await poll();
  assert.equal(el('status-error').textContent, '');
  assert.equal(el('chip-text').textContent, 'Paused');
  assert.equal(el('sessions').children[0], row);
});

test('Pause remains available during a site edit and errors restore the effective policy', async (t) => {
  const { el, handlers, state, poll } = await popup(t, true);
  state.access = { tabScope: 'agent', siteMode: 'ask', blocked: 0 };
  state.tab.site = 'ask';
  await poll();
  assert.match(el('tab-owner').textContent, /allows this site until you restart/);
  const site = el('site-access');
  const gate = Promise.withResolvers();
  handlers.set_site = () => gate.promise;
  site.value = 'session';
  const saving = site.fire('change');
  await el('pause').fire('click');
  assert.equal(state.paused, true);
  assert.equal(site.disabled, true);
  assert.equal(site.value, 'session');
  gate.reject(new Error('Storage failed'));
  await saving;
  assert.equal(site.disabled, false);
  assert.equal(site.value, 'ask');
  assert.equal(el('action-error').textContent, 'Storage failed');
  handlers.set_site = () => ({ ...state.tab, site: 'blocked' });
  state.tab.site = 'blocked';
  site.value = 'always';
  await site.fire('change');
  assert.match(el('action-error').textContent, /Another rule/);
  assert.equal(site.value, 'blocked');
  assert.equal(el('share').hidden, true);
});

test('sharing identifies the displayed origin and excludes private and browser-restricted pages', async (t) => {
  const { el, state, handlers, sent, poll } = await popup(t, true);
  state.access.tabScope = 'agent';
  await poll();
  handlers.share_tab = () => { state.tab.shared = true; };
  await el('share').fire('click');
  assert.deepEqual(sent.find((m) => m.type === 'share_tab'), { type: 'share_tab', tabId: 42, share: true, origin: state.tab.origin });
  assert.equal(el('share').dataset.action, 'unshare');
  state.tab.private = true;
  await poll();
  assert.equal(el('share').hidden, true);
  assert.equal(el('site-rule').hidden, true);
  Object.assign(state.tab, { shared: false, private: false, site: 'builtin-blocked' });
  await poll();
  assert.equal(el('share').hidden, true);
  assert.equal(el('site-rule').hidden, false);
  assert.equal(el('site-access').disabled, true);
  assert.equal(el('site-access').value, 'blocked');
});
