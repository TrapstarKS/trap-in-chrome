// Form commands exercised through the page agent's normal ref lookup and error handling.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../extension/src/content.js', import.meta.url), 'utf8');

function control(localName, attrs = {}) {
  return {
    localName, nodeType: 1, childNodes: [], isConnected: true, events: [], value: '',
    getAttribute: (key) => attrs[key] ?? null,
    hasAttribute: (key) => key in attrs,
    checkVisibility: () => true,
    matches(selector) { return selector === ':disabled' && (this.disabled || this.parentElement?.disabled); },
    getBoundingClientRect: () => ({ left: 5, top: 5, right: 55, bottom: 25, width: 50, height: 20 }),
    focus() { this.ownerDocument.activeElement = this; },
    dispatchEvent(event) { this.events.push(event.type); },
  };
}

function select(multiple = false, attrs = {}) {
  const options = ['Blue', 'Red', 'Red velvet'].map((label, i) => ({
    ...control('option'), label, value: String(i), selected: i === 0,
  }));
  return {
    ...control('select', attrs), multiple, options,
    get selectedOptions() { return options.filter((option) => option.selected); },
  };
}

async function form(...controls) {
  const document = { querySelectorAll: () => controls };
  const window = { innerWidth: 400, innerHeight: 300, getComputedStyle: () => ({}) };
  for (const control of controls) control.ownerDocument = document;
  const sandbox = {
    document, window, ...window, Event, MouseEvent: Event, setTimeout, clearTimeout,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 }, HTMLInputElement: class {}, HTMLTextAreaElement: class {},
  };
  vm.runInNewContext(source, sandbox);
  const { run } = sandbox.__trapInChrome;
  const found = await run('find', { selector: '*' });
  assert.ifError(found.error);
  const refs = found.refs;
  const fill = (...values) => run('fill', { fields: values.map((value, i) => ({ value, ref: refs[i] })) });
  return { fill, run, refs };
}

test('fill_form resolves all options before changing a multi-select', async () => {
  const colors = select(true);
  colors.options[2].disabled = true;
  const { fill } = await form(colors);
  assert.match((await fill(['1', 'Red velvet'])).error, /disabled/);
  assert.match((await fill(['Re'])).error, /Several options/);
  assert.match((await fill([''])).error, /No matching option/);
  assert.deepEqual(colors.selectedOptions, [colors.options[0]]);
  assert.deepEqual(colors.events, []);
  colors.options[2].disabled = false;
  assert.match((await fill(['red', '2'])).text, /Filled 1 field/);
  assert.deepEqual(colors.selectedOptions, colors.options.slice(1));
  assert.deepEqual(colors.events, ['input', 'change']);
  assert.match((await fill([])).text, /Filled 1 field/);
  assert.deepEqual(colors.selectedOptions, []);
});

test('fill_form checks live options and disabled groups before making changes', async () => {
  const colors = select();
  const { fill } = await form(colors);
  const group = control('optgroup');
  colors.options[1].parentElement = group;
  colors.focus = function () {
    this.ownerDocument.activeElement = this;
    group.disabled = true;
  };
  assert.match((await fill('Red')).error, /disabled/);
  colors.options[1].parentElement = control('optgroup', { 'aria-disabled': 'true' });
  assert.match((await fill('Red')).error, /disabled/);
  assert.deepEqual(colors.selectedOptions, [colors.options[0]]);
  assert.deepEqual(colors.events, []);
});

test('fill_form detects rejected selections and canceled checkbox clicks', async () => {
  const colors = select();
  colors.dispatchEvent = () => { colors.options[1].selected = false; };
  const box = control('input', { type: 'checkbox' });
  const { fill } = await form(colors);
  assert.match((await fill([])).error, /one option/);
  assert.match((await fill('Red')).error, /did not keep/);
  const checkbox = await form(box);
  assert.match((await checkbox.fill(true)).error, /did not become checked/);
  assert.deepEqual(box.events, ['mousedown', 'mouseup', 'click']);
});

test('fill_form verifies values after the page handles change events', async () => {
  const colors = select();
  colors.dispatchEvent = (event) => {
    if (event.type === 'change') queueMicrotask(() => { colors.options[1].value = 'different'; });
  };
  const dropdown = await form(colors);
  assert.match((await dropdown.fill('1')).error, /did not keep/);
  const field = control('input');
  field.dispatchEvent = (event) => {
    if (event.type === 'change') queueMicrotask(() => { field.value = ''; });
  };
  const input = await form(field);
  assert.match((await input.fill('Hello')).error, /did not keep/);
});

test('fill_form avoids unnecessary clicks and rejects unknown or detached controls', async () => {
  const radio = control('input', { type: 'radio' });
  radio.checked = true;
  const toggle = control('button', { role: 'switch' });
  const { fill } = await form(radio, toggle);
  assert.match((await fill(false)).error, /another radio button/);
  assert.match((await fill(true, false)).error, /Cannot determine/);
  assert.deepEqual(radio.events, []);
  assert.deepEqual(toggle.events, []);
  const box = control('input', { type: 'checkbox' });
  box.dispatchEvent = (event) => {
    if (event.type === 'click') {
      box.checked = true;
      box.isConnected = false;
    }
  };
  const checkbox = await form(box);
  assert.match((await checkbox.fill(true)).error, /removed/);
});

test('fill_form reports completed fields when a later ref is stale', async () => {
  const box = control('input', { type: 'checkbox' });
  const { fill, refs } = await form(select(), box);
  box.isConnected = false;
  const { error } = await fill('1', true);
  assert.match(error, /Filled 1 field/);
  assert.ok(error.includes('Then failed on ' + refs[1]));
  assert.match(error, /no longer on the page/);
});

test('type_text refuses non-text controls, redirected focus and overlong values before editing', async () => {
  const box = control('input', { type: 'checkbox' });
  const field = control('input');
  const { run, refs } = await form(box, field);
  assert.match((await run('type', { ref: refs[0], text: 'true' })).error, /not a text field/);
  field.maxLength = 3;
  assert.match((await run('type', { ref: refs[1], text: 'long' })).error, /at most 3/);
  field.focus = () => box.focus();
  assert.match((await run('type', { ref: refs[1], text: 'abc' })).error, /focus/);
  assert.deepEqual(field.events, []);
  assert.deepEqual(box.events, []);
});

test('type_text stops when a field changes type on focus or loses focus during selection', async () => {
  const attrs = { type: 'text' };
  const field = control('input', attrs);
  const { run, refs } = await form(field);
  const type = () => run('type', { ref: refs[0], text: 'Hello' });
  const focus = field.focus;
  field.focus = () => { focus.call(field); attrs.type = 'checkbox'; };
  assert.match((await type()).error, /type changed/);
  attrs.type = 'text';
  field.focus = focus;
  field.select = () => { field.ownerDocument.activeElement = null; };
  assert.match((await type()).error, /focus/);
  assert.equal(field.value, '');
  assert.deepEqual(field.events, []);
});

test('type_text normalizes line endings and appends without deleting text on empty input', async () => {
  const notes = control('textarea');
  const { run, refs } = await form(notes);
  const type = (text, mode) => run('type', { ref: refs[0], text, mode });
  assert.ifError((await type('A\r\nB')).error);
  assert.ifError((await type('C', 'append')).error);
  assert.ifError((await type('', 'append')).error);
  assert.equal(notes.value, 'A\nBC');
  assert.deepEqual(notes.events, ['input', 'change', 'input', 'change']);
});

test('a native edit leaves change to the browser when focus moves', async () => {
  const field = control('input');
  const { run, refs } = await form(field);
  field.ownerDocument.execCommand = (_command, _ui, text) => {
    field.value = text;
    field.dispatchEvent(new Event('input'));
    return true;
  };
  assert.ifError((await run('type', { ref: refs[0], text: 'Updated' })).error);
  assert.deepEqual(field.events, ['input']);
});

test('type_text verifies native edits and rich editor text before claiming success', async () => {
  const field = control('input');
  const editor = { ...control('div'), isContentEditable: true, textContent: 'Before' };
  const { run, refs } = await form(field, editor);
  const doc = editor.ownerDocument;
  doc.getSelection = () => ({ removeAllRanges() {}, addRange() {} });
  doc.createRange = () => ({ selectNodeContents() {} });
  doc.execCommand = () => true;
  for (const ref of refs) {
    const result = await run('type', { ref, text: 'Rejected' });
    assert.match(result.error, /did not keep/);
  }
  assert.equal(field.value, '');
  doc.execCommand = () => {
    editor.textContent = 'Line oneLine two';
    editor.innerText = 'Line one\nLine two';
    return true;
  };
  assert.ifError((await run('type', { ref: refs[1], text: 'Line one\nLine two' })).error);
});

test('fill_form detects range clamping before changing the live value', async () => {
  const field = control('input', { type: 'range' });
  field.value = '5';
  field.cloneNode = () => ({
    set value(v) { this.n = Math.min(10, Number(v)); },
    get value() { return String(this.n); },
  });
  const { fill } = await form(field);
  assert.match((await fill(20)).error, /Invalid value/);
  assert.equal(field.value, '5');
  assert.deepEqual(field.events, []);
  assert.ifError((await fill(8)).error);
  assert.equal(field.value, '8');
  assert.deepEqual(field.events, ['input', 'change']);
});

test('fill_form refuses disabled, read-only and sensitive controls without echoing the supplied value', async () => {
  for (const [input, reason] of [
    [control('input', { 'aria-disabled': 'true', type: 'checkbox' }), /disabled/],
    [control('input', { 'aria-readonly': 'true' }), /read-only/],
    [control('input', { autocomplete: 'one-time-code' }), /one-time code/],
    [control('input', { type: 'password' }), /password/],
    [select(false, { autocomplete: 'cc-exp-month' }), /payment/],
  ]) {
    const { fill } = await form(input);
    const { error } = await fill('123456');
    assert.match(error, reason);
    assert.doesNotMatch(error, /123456/);
    assert.deepEqual(input.events, []);
  }
});
