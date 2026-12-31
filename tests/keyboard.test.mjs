// Run keyboard commands through the page agent with a small focusable document.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../extension/src/content.js', import.meta.url), 'utf8');

function control(localName, attrs = {}) {
  return {
    nodeType: 1, localName, attrs, isConnected: true, childNodes: [], events: [], value: '',
    tabIndex: Number(attrs.tabindex || 0),
    getAttribute: (key) => attrs[key] ?? null,
    hasAttribute: (key) => key in attrs,
    checkVisibility: () => true,
    matches(selector) {
      if (selector === ':disabled') return !!this.disabled || (localName === 'option' && !!this.parentElement?.disabled);
      if (selector === ':modal') return !!this.modal && this.open;
      return ['input', 'button', 'select', 'textarea'].includes(localName);
    },
    getBoundingClientRect: () => ({ left: 5, top: 5, right: 55, bottom: 25, width: 50, height: 20 }),
    focus() { if (!this.disabled) this.ownerDocument.activeElement = this; },
    dispatchEvent(event) {
      this.events.push(event.type);
      this.onEvent?.(event);
    },
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
  };
}

function dropdown(attrs) {
  return {
    ...control('select', attrs), selectedIndex: 0,
    options: ['A', 'B', 'C', 'D', 'E', 'F'].map((label) => ({ ...control('option'), label })),
    get selectedOptions() { return [this.options[this.selectedIndex]].filter(Boolean); },
  };
}

function dialog(modal = true, attrs) {
  return {
    ...control('dialog', attrs), modal, open: true, closeCalls: 0,
    close() { this.open = false; this.closeCalls++; },
  };
}

async function page(...controls) {
  const body = control('body');
  body.childNodes = controls;
  const document = {
    body, activeElement: body, execCommand: () => false,
    querySelectorAll(selector) {
      if (selector === 'dialog[open]:modal') return controls.filter((el) => el.matches(':modal'));
      if (selector === 'dialog[open]') return controls.filter((el) => el.localName === 'dialog' && el.open);
      return controls;
    },
  };
  const window = { innerWidth: 400, innerHeight: 300, getComputedStyle: () => ({}) };
  for (const el of [body, ...controls]) el.ownerDocument = document;
  const sandbox = {
    document, window, ...window, Node: { ELEMENT_NODE: 1 }, Event, KeyboardEvent: Event,
    HTMLInputElement: class {}, HTMLTextAreaElement: class {}, setTimeout, clearTimeout,
  };
  vm.runInNewContext(source, sandbox);
  const { run } = sandbox.__trapInChrome;
  const { refs, error } = await run('find', { selector: '*' });
  assert.ifError(error);
  const press = (keys, el) => run('keys', { keys, ref: el && refs[controls.indexOf(el)] });
  return { document, press };
}

test('press_key parses the whole sequence before focusing, including literal plus', async () => {
  const field = control('input');
  const { document, press } = await page(field);
  for (const keys of ['a Enter+b', 'constructor', '__proto__+x', 'Ctrl+']) {
    assert.match((await press(keys, field)).error, /Unknown key/);
    assert.equal(document.activeElement, document.body);
  }
  assert.ifError((await press('+ Control++ Space', field)).error);
  assert.equal(field.value, '+ ');
});

test('press_key refuses sensitive edits and disabled or read-only controls before sending key events', async () => {
  for (const [field, keys, reason] of [
    [control('input', { type: 'password' }), ['Space', 'Shift+Space', 'a', 'Backspace', 'Delete', 'Enter'], /password/],
    [control('input', { type: 'month', autocomplete: 'cc-exp' }), ['1'], /payment/],
    [control('textarea', { autocomplete: 'one-time-code' }), ['Enter', '1'], /one-time code/],
    [dropdown({ autocomplete: 'cc-exp-year' }), ['ArrowDown', 'Home', 'End', '2'], /payment/],
    [control('input', { type: 'file' }), ['Enter', 'Space'], /File/],
    [control('input', { 'aria-readonly': 'true' }), ['Space', 'Delete'], /read-only/],
    [control('button', { 'aria-disabled': 'true' }), ['Enter', 'Space'], /disabled/],
  ]) {
    field.value = 'private';
    const { press } = await page(field);
    for (const key of keys) {
      const { error } = await press(key, field);
      assert.match(error, reason, `${field.localName} with ${key}`);
      assert.doesNotMatch(error, /private/);
    }
    assert.equal(field.value, 'private');
    assert.deepEqual(field.events, []);
  }
});

test('select arrows and Home/End skip unavailable options and only fire events for changes', async () => {
  const field = dropdown();
  field.options[1].disabled = true;
  field.options[2].parentElement = { ...control('optgroup'), disabled: true };
  field.options[3].parentElement = control('optgroup', { 'aria-disabled': 'true' });
  field.options[5].hidden = true;
  const { press } = await page(field);
  assert.match((await press('ArrowDown', field)).text, /selected "E"/);
  assert.equal(field.selectedIndex, 4);
  assert.deepEqual(field.events, ['keydown', 'input', 'change', 'keyup']);
  field.events.length = 0;
  assert.match((await press('End ArrowRight')).text, /selection unchanged/);
  assert.deepEqual(field.events, ['keydown', 'keyup', 'keydown', 'keyup']);
  assert.match((await press('ArrowUp')).text, /selected "A"/);
  assert.match((await press('End Home')).text, /selected "E".*selected "A"/);
  assert.equal(field.selectedIndex, 0);
});

test('press_key respects cancellation and reports a selection reverted by the page', async () => {
  const field = dropdown();
  const { press } = await page(field);
  field.onEvent = (event) => event.preventDefault();
  assert.ifError((await press('ArrowDown', field)).error);
  assert.equal(field.selectedIndex, 0);
  assert.deepEqual(field.events, ['keydown', 'keyup']);
  field.onEvent = (event) => {
    if (event.type === 'change') queueMicrotask(() => { field.selectedIndex = 0; });
  };
  assert.match((await press('ArrowDown')).error, /did not keep/);
});

test('press_key focuses a focusable ref even when it contains a text field', async () => {
  const group = control('div', { tabindex: '-1' });
  const field = control('input');
  group.querySelector = () => field;
  const { document, press } = await page(group, field);
  assert.ifError((await press('a', group)).error);
  assert.equal(document.activeElement, group);
  assert.deepEqual(group.events, ['keydown', 'keypress', 'keyup']);
  assert.deepEqual(field.events, []);
});

test('press_key checks focus and writability across focus, keydown and keypress handlers', async () => {
  const field = control('input');
  const other = control('input');
  const { document, press } = await page(field, other);
  const focus = field.focus;
  field.focus = () => other.focus();
  assert.match((await press('a', field)).error, /focus/);
  assert.deepEqual(other.events, []);
  field.focus = focus;
  field.onEvent = (event) => { if (event.type === 'keydown') other.focus(); };
  assert.ifError((await press('a', field)).error);
  assert.equal(document.activeElement, other);
  assert.deepEqual(field.events, ['keydown']);
  assert.deepEqual(other.events, ['keyup']);
  field.onEvent = (event) => { if (event.type === 'keypress') field.attrs.type = 'password'; };
  assert.match((await press('Space', field)).error, /password/);
  assert.equal(field.value, '');
  assert.equal(other.value, '');
});

test('fallback edits recheck the field after an unsuccessful browser edit', async () => {
  const field = control('input');
  const other = control('input');
  const { document, press } = await page(field, other);
  field.value = 'abc';
  document.execCommand = () => { other.focus(); return false; };
  assert.match((await press('Space', field)).error, /focus/);
  document.execCommand = () => { field.attrs.type = 'password'; return false; };
  assert.match((await press('Backspace', field)).error, /password/);
  assert.equal(field.value, 'abc');
  assert.equal(other.value, '');
  assert.ok(!field.events.includes('input'));
});

test('fallback edits respect the selection, field length and deletion boundaries', async () => {
  const field = control('input');
  const { press } = await page(field);
  field.value = 'abc';
  field.maxLength = 3;
  field.setSelectionRange(1, 2);
  assert.ifError((await press('Space', field)).error);
  assert.equal(field.value, 'a c');
  assert.equal(field.selectionStart, 2);
  assert.match((await press('x')).error, /at most 3/);
  assert.ifError((await press('Backspace Delete Delete')).error);
  assert.equal(field.value, 'a');
  assert.equal(field.events.filter((type) => type === 'input').length, 3);
});

test('Tab follows positive tab order, skips inert and disabled fields and rechecks the next target', async () => {
  const last = control('input');
  const first = control('input', { tabindex: '1' });
  const second = control('input', { tabindex: '2', type: 'password' });
  const disabled = control('input', { tabindex: '1' });
  disabled.disabled = true;
  const inert = control('input', { tabindex: '1' });
  inert.inert = true;
  const { document, press } = await page(last, second, first, inert, disabled);
  assert.match((await press('Tab Tab Space')).error, /password/);
  assert.equal(document.activeElement, second);
  assert.deepEqual(second.events, ['keyup']);
  assert.ifError((await press('Shift+Tab')).error);
  assert.equal(document.activeElement, first);
  assert.ifError((await press('Shift+Tab')).error);
  assert.equal(document.activeElement, last);
});

test('Escape targets the focused modal across a shadow boundary, regardless of document order', async () => {
  const active = dialog();
  const background = dialog();
  const panel = dialog(false);
  const field = control('input');
  field.getRootNode = () => ({ host: active });
  const { press } = await page(active, field, background, panel);
  assert.match((await press('Escape', field)).text, /closed a dialog/);
  assert.equal(active.closeCalls, 1);
  assert.equal(background.open, true);
  assert.equal(panel.open, true);
});

test('Escape without focus inside a dialog only dismisses an unambiguous modal', async () => {
  const first = dialog();
  const second = dialog();
  const panel = dialog(false);
  const { press } = await page(first, second, panel);
  assert.doesNotMatch((await press('Escape')).text, /closed/);
  assert.ok(first.open && second.open && panel.open);
  second.open = false;
  assert.match((await press('Esc')).text, /closed a dialog/);
  assert.equal(first.closeCalls, 1);
  assert.doesNotMatch((await press('Escape')).text, /closed/);
  assert.equal(panel.open, true);
});

test('Escape honors closedby and uses the native close request when available', async () => {
  const panel = dialog(false);
  const field = control('input');
  field.parentElement = panel;
  const { press } = await page(panel, field);
  let requests = 0;
  panel.requestClose = () => { requests++; panel.close(); };
  assert.match((await press('Escape', field)).text, /stayed open/);
  panel.modal = true;
  panel.attrs.closedby = 'none';
  assert.match((await press('Escape')).text, /stayed open/);
  assert.equal(requests, 0);
  panel.modal = false;
  panel.attrs.closedby = 'closeRequest';
  assert.match((await press('Escape')).text, /closed a dialog/);
  assert.equal(requests, 1);
  assert.deepEqual(panel.events, []);
});

test('Escape respects both keydown and cancel handlers and never closes a dialog twice', async () => {
  const active = dialog();
  const field = control('input');
  field.parentElement = active;
  const { press } = await page(active, field);
  field.onEvent = (event) => { if (event.type === 'keydown') event.preventDefault(); };
  assert.match((await press('Escape', field)).text, /stayed open/);
  assert.deepEqual(active.events, []);
  field.onEvent = null;
  active.onEvent = (event) => event.preventDefault();
  assert.match((await press('Escape')).text, /stayed open/);
  assert.deepEqual(active.events, ['cancel']);
  assert.equal(active.closeCalls, 0);
  active.onEvent = () => active.close();
  assert.match((await press('Escape')).text, /closed a dialog/);
  assert.equal(active.closeCalls, 1);
});

test('Escape reports when the page immediately reopens or removes the dialog', async () => {
  const active = dialog();
  const { press } = await page(active);
  active.requestClose = () => {
    active.close();
    queueMicrotask(() => { active.open = true; });
  };
  assert.match((await press('Escape')).text, /stayed open/);
  assert.equal(active.closeCalls, 1);
  delete active.requestClose;
  active.onEvent = () => { active.isConnected = false; };
  assert.match((await press('Escape')).text, /removed the dialog/);
  assert.equal(active.closeCalls, 1);
});

test('Escape leaves a replacement dialog opened by keydown alone', async () => {
  const first = dialog();
  const replacement = dialog();
  replacement.open = false;
  const { document, press } = await page(first, replacement);
  document.body.onEvent = (event) => {
    if (event.type !== 'keydown') return;
    first.close();
    replacement.open = true;
  };
  assert.match((await press('Escape')).text, /closed a dialog/);
  assert.equal(first.closeCalls, 1);
  assert.equal(replacement.open, true);
  assert.deepEqual(replacement.events, []);
});
