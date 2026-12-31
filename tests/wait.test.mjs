// Run the real page wait with a deterministic clock and a list of rendered rows.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const code = fs.readFileSync(new URL('../extension/src/content.js', import.meta.url), 'utf8');

function fixture(count, tick) {
  let now = 0;
  let notify;
  const observed = [];
  const body = { localName: 'body', nodeType: 1, innerText: 'Ready', contains: () => true };
  const document = { body, documentElement: body, querySelectorAll: () => rows };
  const rows = Array.from({ length: count }, () => ({
    localName: 'li', nodeType: 1, parentElement: body, ownerDocument: document, isConnected: true,
    textContent: 'Ready', childNodes: [], getAttribute: () => null, checkVisibility: () => true,
    contains(el) { return el === this; },
    getRootNode: () => document,
    getBoundingClientRect: () => ({ left: 0, top: 900, right: 100, bottom: 920, width: 100, height: 20 }),
  }));
  const sandbox = {
    document,
    Node: { ELEMENT_NODE: 1 },
    window: { innerWidth: 1200, innerHeight: 800, getComputedStyle: () => ({ position: 'static' }) },
    Date: { now: () => now },
    setTimeout(fn, delay) {
      now += Math.ceil(delay);
      tick?.({ rows, body, now, agent: sandbox.__trapInChrome, mutate: (target, removedNodes = []) => notify([{ target, removedNodes }]) });
      fn();
    },
    clearTimeout() {},
    MutationObserver: class {
      constructor(callback) { notify = callback; }
      observe(tree) { observed.push(tree); }
      disconnect() { notify = null; }
    },
  };
  vm.runInNewContext(code, sandbox);
  const wait = (args) => sandbox.__trapInChrome.run('wait', { selector: 'li', timeout: 0.5, ...args });
  return { wait, rows, document, observed };
}

const onscreen = () => ({ left: 0, top: 10, right: 100, bottom: 30, width: 100, height: 20 });

test('stableMs detects replacement of a late row even when the count and text stay the same', async () => {
  const { wait } = fixture(80, ({ rows, body, mutate }) => {
    rows[79] = { ...rows[79] };
    mutate(body);
  });
  assert.match((await wait({ stableMs: 200 })).error, /stableMs needs 200 ms/);
});

test('stableMs ignores a ticking sibling of a large list but notices mutations in its last row', async () => {
  const still = fixture(401, ({ body, mutate }) => mutate({ nodeType: 1, parentElement: body }));
  assert.match((await still.wait({ stableMs: 200 })).text, /matches 401 elements/);
  const busy = fixture(401, ({ rows, mutate }) => mutate(rows.at(-1)));
  assert.match((await busy.wait({ stableMs: 200 })).error, /stableMs needs 200 ms/);
});

test('a sibling excluded by the text filter cannot reset stableMs by appearing and disappearing', async () => {
  const { wait } = fixture(1, ({ rows }) => {
    if (rows.length === 2) rows.pop();
    else rows.push({ ...rows[0], textContent: 'Loading' });
  });
  assert.match((await wait({ text: 'Ready', stableMs: 200 })).text, /matches 1 element /);
});

test('a match removed and reinserted between polls is unstable', async () => {
  const { wait } = fixture(1, ({ rows, body, mutate }) => mutate(body, [rows[0]]));
  assert.match((await wait({ stableMs: 200 })).error, /stableMs needs 200 ms/);
});

test('a large list in a shadow root needs only one observer registration for that tree', async () => {
  const shadow = {};
  const { wait, rows, observed } = fixture(1000);
  for (const row of rows) row.getRootNode = () => shadow;
  const result = await wait({ stableMs: 200, minCount: 1000 });
  assert.match(result.text, /matches 1000 elements/);
  assert.equal(result.refs.length, 20);
  assert.equal(observed.filter((tree) => tree === shadow).length, 1);
});

test('a pause wins over a match that appears during the same poll', async () => {
  const { wait } = fixture(1, ({ rows, agent }) => {
    agent.run('indicator', { state: 'hidden', paused: true });
    agent.run('indicator', { state: 'hidden', paused: false });
    rows[0].textContent = 'Done';
  });
  assert.match((await wait({ text: 'Done' })).error, /paused all agents/);
  assert.match((await wait({ text: 'Done' })).text, /matches 1 element/);
});

test('stableMs starts over when the condition fails and then returns on the same element', async () => {
  const { wait } = fixture(1, ({ rows, now }) => {
    rows[0].textContent = now < 350 ? 'Loading' : 'Ready';
  });
  assert.match((await wait({ textGone: 'Loading', stableMs: 200 })).error, /stableMs needs 200 ms/);
});

test('wait does not report success if the quiet period ends after the deadline', async () => {
  const { wait } = fixture(1);
  assert.match((await wait({ stableMs: 550 })).error, /Timed out after 0\.5 s.*longer than the timeout/);
});

test('the last sleep ends when stableMs is satisfied, even just before the deadline', async () => {
  const { wait } = fixture(1);
  assert.match((await wait({ stableMs: 499 })).text, /no changes for 499 ms/);
});

test('an offscreen match containing the text is not reported as text elsewhere', async () => {
  const { wait } = fixture(1);
  const { error } = await wait({ text: 'Ready', state: 'inViewport' });
  assert.match(error, /outside the viewport/);
  assert.doesNotMatch(error, /elsewhere|None contains/);
});

test('viewport diagnostics distinguish partial text matches without checking layout again', async () => {
  let checks = 0;
  let polls = 0;
  const { wait, rows, document } = fixture(2);
  document.querySelectorAll = (selector) => {
    if (selector === 'li') polls++;
    return rows;
  };
  for (const row of rows) row.checkVisibility = () => { checks++; return true; };
  rows[0].getBoundingClientRect = onscreen;
  const { error } = await wait({ text: 'Ready', state: 'inViewport', minCount: 2 });
  assert.match(error, /2 visible, 1 in the viewport/);
  assert.match(error, /outside the viewport/);
  assert.match(error, /2 are needed/);
  assert.doesNotMatch(error, /elsewhere|None contains/);
  assert.equal(checks, 2 * polls);
});

test('textGone checks offscreen rows even when the requested text is already in the viewport', async () => {
  const { wait, rows } = fixture(2);
  rows[0].getBoundingClientRect = onscreen;
  rows[1].textContent = 'Loading';
  const args = { text: 'Ready', textGone: 'Loading', state: 'inViewport' };
  assert.match((await wait(args)).error, /1 still contains "Loading"/);
  rows[1].textContent = 'Ready';
  assert.match((await wait(args)).text, /matches 1 element in the viewport/);
});

test('combined text checks read each rendered row only once on a successful poll', async () => {
  const { wait, rows } = fixture(1000);
  let reads = 0;
  for (const row of rows) Object.defineProperty(row, 'innerText', { get() { reads++; return this.textContent; } });
  const result = await wait({ text: 'Ready', textGone: 'Loading', minCount: 1000 });
  assert.match(result.text, /matches 1000 elements/);
  assert.equal(reads, 1000);
});

test('an offscreen ref retains its own text and a removed ref counts as hidden', async () => {
  const { wait, rows } = fixture(1);
  const [ref] = (await wait({})).refs;
  const { error } = await wait({ selector: undefined, ref, state: 'inViewport', text: 'Ready' });
  assert.match(error, /outside the viewport/);
  assert.doesNotMatch(error, /elsewhere/);
  rows[0].isConnected = false;
  assert.match((await wait({ selector: undefined, ref, state: 'hidden' })).text, /is hidden/);
});
