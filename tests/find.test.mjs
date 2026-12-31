// Exercise page readers in the same document so refs, names and scope use the real code.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { TOOL_DEFINITIONS, validateArgs } from '../server/src/tools.js';

const source = fs.readFileSync(new URL('../extension/src/content.js', import.meta.url), 'utf8');

function descendants(root) {
  return root.childNodes.flatMap((node) => [node, ...descendants(node)]);
}

function element(localName, attrs = {}, ...children) {
  const el = {
    localName, nodeType: 1, isConnected: true, id: attrs.id ?? '',
    childNodes: children.map((n) => typeof n === 'string' ? { nodeType: 3, nodeValue: n, childNodes: [] } : n),
    getAttribute: (key) => attrs[key] ?? null,
    hasAttribute: (key) => key in attrs,
    get textContent() { return this.childNodes.map((n) => n.nodeValue ?? n.textContent).join(''); },
    checkVisibility() { return !this.hidden; },
    getBoundingClientRect: () => ({ left: 5, top: 5, right: 55, bottom: 25, width: 50, height: 20 }),
    contains(n) { return n === this || descendants(this).includes(n); },
    matches(selector) {
      return selector.split(', ').some((s) => {
        const attr = /^\[([\w-]+)="?([\w-]+)"?( i)?\]$/.exec(s);
        if (attr) return attr[3] ? attrs[attr[1]]?.toLowerCase() === attr[2] : attrs[attr[1]] === attr[2];
        return s === '*' || s === '#' + this.id || s === localName;
      });
    },
    closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector); },
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; },
    querySelectorAll(selector) {
      if (selector === '[') throw new SyntaxError();
      return descendants(this).filter((n) => n.nodeType === 1 && n.matches(selector));
    },
  };
  for (const child of el.childNodes) child.parentElement = el;
  return el;
}

function pageAgent(...children) {
  const body = element('body', {}, ...children);
  const document = {
    body,
    querySelectorAll: (selector) => body.querySelectorAll(selector),
    createTreeWalker(root) {
      const nodes = descendants(root).filter((n) => n.nodeType === 3).values();
      return { nextNode: () => nodes.next().value };
    },
  };
  const window = { innerWidth: 600, innerHeight: 400, getComputedStyle: () => ({ position: 'static', overflowX: 'visible', overflowY: 'visible' }) };
  for (const n of [body, ...descendants(body)]) n.ownerDocument = document;
  const location = new URL('https://shop.example/catalog/');
  const sandbox = { document, window, ...window, location, URL, Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 }, NodeFilter: { SHOW_TEXT: 4 } };
  vm.runInNewContext(source, sandbox);
  return async (cmd, args) => structuredClone(await sandbox.__trapInChrome.run(cmd, args));
}

function page(...children) {
  const run = pageAgent(...children);
  return (args) => run('find', args);
}

test('extract_links validates options and exposes only read access', () => {
  const tool = TOOL_DEFINITIONS.find((t) => t.name === 'extract_links');
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(validateArgs(tool.inputSchema, { ref: 'ab12.e1', scope: 'same-origin', query: 'Order', unique: false, limit: 2, offset: 3 }), null);
  for (const args of [{ scope: 'other' }, { unique: 1 }, { offset: -1 }, { limit: 101 }, { limit: 0 }, { constructor: 'bogus' }]) {
    assert.ok(validateArgs(tool.inputSchema, args));
  }
});

test('extract_links returns just matching web anchors, resolved against each document base', async () => {
  const link = (href, label, baseURI = 'https://shop.example/catalog/') => Object.assign(element('a', { href }, label), { baseURI });
  const hidden = element('div', { 'aria-hidden': 'true' }, link('/hidden', 'Hidden'));
  const shadow = element('section');
  shadow.shadowRoot = element('div', {}, link('/guide', 'Guide'));
  const frame = element('iframe');
  frame.contentDocument = { body: element('body', {}, link('item', 'Frame item', 'https://shop.example/frame/')) };
  const section = element('nav', {}, link('./x', 'One'), link('/catalog/x', 'Two'), hidden, shadow, frame);
  const run = pageAgent(
    link('https://docs.example/start', 'External'), section,
    ...['', 'mailto:hi@example.org', 'data:text/plain,hello', 'javascript:void 0', 'file:///tmp/test', 'https://user:pw@example.org/', 'https://[', 'a'.repeat(8193)]
      .map((href) => link(href, 'Skip')),
  );
  const [ref] = (await run('find', { selector: 'nav' })).refs;
  const first = await run('links', { ref, limit: 2 });
  const { links, nextOffset } = JSON.parse(first.text);
  assert.equal(nextOffset, 2);
  assert.deepEqual(first.refs, links.map((l) => l.ref));
  assert.deepEqual(links.map((l) => l.url), ['https://shop.example/catalog/x', 'https://shop.example/guide']);
  const last = JSON.parse((await run('links', { scope: 'same-origin', offset: nextOffset, limit: 1 })).text);
  assert.equal(last.nextOffset, null);
  assert.equal(last.links[0].url, 'https://shop.example/frame/item');
  const visible = JSON.parse((await run('links', { unique: false })).text);
  assert.deepEqual(visible.links.map((l) => l.name), ['External', 'One', 'Two', 'Guide', 'Frame item']);
  const second = JSON.parse((await run('links', { query: ' TWO ' })).text);
  assert.deepEqual(second.links, [visible.links[2]], 'apply the query before deduplication');
  const external = JSON.parse((await run('links', { query: 'DOCS.EXAMPLE', scope: 'external' })).text);
  assert.deepEqual(external.links, [visible.links[0]]);
  assert.deepEqual(JSON.parse((await run('links', { ref: links[0].ref })).text).links, [links[0]]);
  section.isConnected = false;
  assert.match((await run('links', { ref })).error, /no longer on the page/);
});

test('find accepts a ref with a selector or an exact query and validates argument types', () => {
  const schema = TOOL_DEFINITIONS.find((t) => t.name === 'find').inputSchema;
  assert.equal(validateArgs(schema, { ref: 'ab12.e1', query: 'Save', exact: true }), null);
  assert.equal(validateArgs(schema, { ref: '$prev', selector: 'button' }), null);
  assert.match(validateArgs(schema, { ref: 1 }), /ref must be a string/);
  assert.match(validateArgs(schema, { exact: 'true' }), /exact must be true or false/);
});

test('exact queries compare entire accessible names in page order, with literal role words', async () => {
  const find = page(
    element('button', {}, 'Save button'),
    element('dialog', { 'aria-label': 'Edit' },
      element('button', {}, '  SAVE\n  button '),
      element('button', {}, 'Save button as'),
      element('button', { 'aria-label': 'Cancel' }, 'Save button'),
      element('button', { 'aria-label': 'Save button' }, 'Submit'),
      element('button', { 'aria-hidden': 'true' }, 'Save button'),
      element('button')),
  );
  const [ref] = (await find({ selector: 'dialog' })).refs;
  const buttons = await find({ ref, selector: 'button' });
  assert.equal(buttons.refs.length, 5);
  const result = await find({ ref, query: '  save\tBUTTON ', exact: true });
  assert.deepEqual(result.refs, [buttons.refs[0], buttons.refs[3]]);
  const limited = await find({ ref, query: 'Save button', exact: true, limit: 1 });
  assert.deepEqual(limited.refs, [buttons.refs[0]]);
  assert.match(limited.text, /1 more/);
  const none = await find({ ref, query: 'Save', exact: true });
  assert.deepEqual(none.refs, []);
  assert.doesNotMatch(none.text, /Unnamed controls|\[ref=/);
  assert.deepEqual((await find({ ref, query: 'Edit', exact: true })).refs, [ref]);
  assert.deepEqual((await find({ ref, selector: 'dialog' })).refs, [ref]);
});

test('exact search reads long labels across children and never matches a truncated prefix', async () => {
  const prefix = 'a'.repeat(220);
  const overBudget = 'b'.repeat(8200);
  const find = page(
    element('button', {}, prefix, element('span', {}, 'OK')),
    element('button', {}, overBudget, element('span', {}, 'Cancel')),
  );
  assert.deepEqual((await find({ query: prefix, exact: true })).refs, []);
  assert.equal((await find({ query: prefix + ' OK', exact: true })).refs.length, 1);
  assert.deepEqual((await find({ query: overBudget, exact: true })).refs, []);
});

test('a freshly returned ref still resolves after a detached node was pruned and reattached', async () => {
  const button = element('button', { id: 'save' }, 'Save');
  const run = pageAgent(button, ...Array.from({ length: 500 }, (_, i) => element('a', { href: 'https://example.com/' + i })));
  const [ref] = (await run('find', { selector: '#save' })).refs;
  button.isConnected = false;
  for (let offset = 0; offset < 500; offset += 100) {
    assert.equal((await run('links', { offset, limit: 100 })).refs.length, 100);
  }
  button.isConnected = true;
  assert.deepEqual((await run('find', { selector: '#save' })).refs, [ref]);
  assert.deepEqual((await run('find', { ref, query: 'Save', exact: true })).refs, [ref]);
});

test('ranked search keeps text matches, counts and unnamed control hints within the ref', async () => {
  const find = page(
    element('div', {}, 'Outside', element('em', {}, 'Inside')),
    element('button'),
    element('dialog', {}, element('button')),
  );
  const [textRef] = (await find({ selector: 'em' })).refs;
  const result = await find({ ref: textRef, query: 'Inside' });
  assert.deepEqual(result.refs, [textRef]);
  assert.doesNotMatch(result.text, /Outside/);
  const [ref] = (await find({ selector: 'dialog' })).refs;
  const [outside, inside] = (await find({ selector: 'button' })).refs;
  assert.deepEqual((await find({ ref, query: 'button' })).refs, [inside]);
  const none = await find({ ref, query: 'Missing button' });
  assert.match(none.text, /1 button/);
  assert.ok(none.text.includes(inside));
  assert.ok(!none.text.includes(outside));
});

test('a ref to a shadow host or same-origin frame searches its own embedded tree', async () => {
  const host = element('x-dialog');
  const frame = element('iframe');
  const embedded = element('body', {}, element('button', {}, 'Apply'));
  host.shadowRoot = element('fragment', {}, frame);
  frame.contentDocument = { body: embedded, querySelectorAll: (s) => embedded.querySelectorAll(s) };
  const find = page(element('button', {}, 'Apply'), host);
  frame.ownerDocument = host.ownerDocument;
  embedded.ownerDocument = host.ownerDocument;
  embedded.childNodes[0].ownerDocument = frame.contentDocument;
  const [hostRef] = (await find({ selector: 'x-dialog' })).refs;
  const [frameRef] = (await find({ ref: hostRef, selector: 'iframe' })).refs;
  assert.ok(frameRef);
  const [outside, inside] = (await find({ selector: 'button' })).refs;
  assert.ok(inside && inside !== outside);
  for (const ref of [hostRef, frameRef]) {
    assert.deepEqual((await find({ ref, selector: 'button' })).refs, [inside]);
    assert.deepEqual((await find({ ref, query: 'Apply', exact: true })).refs, [inside]);
  }
});

test('invalid inputs, hidden elements and stale refs never fall back to the whole page', async () => {
  const dialog = element('dialog');
  const find = page(dialog, element('button', {}, 'Save'));
  const [ref] = (await find({ selector: 'dialog' })).refs;
  assert.match((await find({ query: '  ', exact: true })).error, /Pass query or selector/);
  assert.match((await find({ query: 'Save', selector: 'button' })).error, /only one/);
  assert.match((await find({ selector: 'button', exact: true })).error, /exact with query only/);
  assert.match((await find({ ref, selector: '[' })).error, /Invalid CSS selector/);
  assert.match((await find({ ref: '', query: 'Save' })).error, /ref is empty/);
  dialog.hidden = true;
  assert.match((await find({ ref, query: 'Save' })).error, /hidden/);
  dialog.isConnected = false;
  assert.match((await find({ ref, selector: 'button' })).error, /no longer on the page/);
});

test('readers show current alerts before main once, preserving document order and explicit scopes on request', async () => {
  const alert = element('div', { role: 'alert' }, 'Payment failed');
  const run = pageAgent(
    element('main', {}, 'Checkout', element('div', { role: 'alert' }, 'Check your address')),
    element('aside', {}, alert),
    element('div', { role: 'alert' }),
    element('div', { 'aria-hidden': 'true' }, element('div', { role: 'alert' }, 'Hidden alert')),
  );
  const [main] = (await run('find', { selector: 'main' })).refs;
  assert.equal((await run('find', { query: 'alert' })).refs.length, 2);
  for (const cmd of ['snapshot', 'text']) {
    const result = await run(cmd, {});
    assert.ifError(result.error);
    assert.match(result.text, /Payment failed[\s\S]*Checkout/);
    assert.doesNotMatch(result.text, /Hidden alert/);
    assert.equal(result.text.match(/Payment failed/g).length, 1);
    assert.equal(result.text.match(/Check your address/g).length, 1);
    if (cmd === 'snapshot') assert.equal(result.text.match(/alert \[ref=/g).length, 2);
    assert.match((await run(cmd, { region: 'all' })).text, /Checkout[\s\S]*Payment failed/);
    assert.doesNotMatch((await run(cmd, { ref: main })).text, /Payment failed/);
  }
  alert.childNodes[0].nodeValue = 'Card declined';
  assert.match((await run('text', { grep: 'declined' })).text, /Card declined/);
  assert.match((await run('snapshot', { filter: 'interactive' })).text, /Card declined/);
  alert.hidden = true;
  assert.doesNotMatch((await run('text')).text, /Card declined/);
});

test('nested alert dialogs and their controls appear once, including without a main landmark', async () => {
  const run = pageAgent(
    element('div', {}, 'Page content'),
    element('aside', {}, element('div', { role: 'alertdialog', 'aria-label': 'Delete draft' },
      element('div', { role: 'alert' }, 'Alert: unsaved changes'),
      element('button', {}, 'Keep editing'))),
  );
  const snapshot = await run('snapshot', { filter: 'interactive' });
  assert.ifError(snapshot.error);
  assert.match(snapshot.text, /alertdialog "Delete draft"[\s\S]*Alert: unsaved changes[\s\S]*button "Keep editing"/);
  assert.equal(snapshot.refs.length, 3);
  const text = (await run('text')).text;
  assert.match(text, /Alert: unsaved changes[\s\S]*Page content/);
  assert.equal(text.match(/unsaved changes/g).length, 1);
  for (const query of ['alertdialog', 'alert dialog', 'alert dialogs']) {
    assert.deepEqual((await run('find', { query })).refs, [snapshot.refs[0]]);
  }
  const result = await run('find', { query: 'alerts' });
  assert.deepEqual(result.refs, [snapshot.refs[1]]);
  assert.match(result.text, /alert "Alert: unsaved changes"/);
  assert.deepEqual((await run('find', { ref: snapshot.refs[0], query: 'Keep editing button' })).refs, [snapshot.refs[2]]);
});
