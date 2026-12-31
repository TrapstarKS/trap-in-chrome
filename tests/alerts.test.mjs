import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { armAlerts } from '../extension/src/bg/alerts.js';
import { TOOL_DEFINITIONS, validateArgs } from '../server/src/tools.js';

const origin = 'https://example.org';
const tab = { id: 12, url: origin + '/notes' };
const channel = 'random-event-id';
const source = readFileSync(new URL('../extension/src/content.js', import.meta.url), 'utf8');
const scripting = {};
globalThis.browser = { runtime: { getManifest: () => ({ version: '0.4.0' }) }, scripting };
const { runInPage } = await import('../extension/src/bg/page.js');

function fixture(t) {
  const window = new EventTarget();
  const calls = [];
  // A proxy has a native function signature in the mock page.
  window.alert = new Proxy((message) => { calls.push(message); }, {});
  window.confirm = window.prompt = () => assert.fail('unexpected dialog');
  const original = window.alert;
  const globals = { window, location: new URL(tab.url), Event, CustomEvent, setTimeout, clearTimeout, queueMicrotask };
  const install = vm.runInNewContext('(' + armAlerts.toString() + ')', globals);
  const arm = (url = origin, deadline = Date.now() + 5000) => install(url, channel, deadline);
  const signal = (suffix) => window.dispatchEvent(new Event(channel + ':' + suffix));
  const body = { localName: 'body', dispatchEvent(e) { this.handler?.(e); }, getAttribute() { return null; }, matches() { return false; } };
  const isolated = { ...globals, document: { body, activeElement: body }, KeyboardEvent: Event };
  vm.runInNewContext(source, isolated);
  const press = (deadline) => isolated.__trapInChrome.run('keys', { keys: 'F5' }, { channel, deadline });
  t.after(() => signal('done'));
  return { window, original, calls, signal, arm, press, body };
}

test('the page helper stays inert between input events and leaves confirm and prompt alone', async (t) => {
  const { arm, window, original, calls, signal } = fixture(t);
  const { confirm, prompt } = window;
  assert.equal(arm(), true);
  assert.equal(window.alert, original);
  signal('start');
  const wrapper = window.alert;
  assert.notEqual(wrapper, original);
  wrapper('message');
  assert.equal(window.confirm, confirm);
  assert.equal(window.prompt, prompt);
  signal('end');
  assert.equal(window.alert, original);
  wrapper('retained');
  signal('start');
  await Promise.resolve(); // Lost the end event.
  assert.equal(window.alert, original);
  signal('start');
  window.dispatchEvent(new Event('pagehide'));
  signal('start');
  window.alert('later');
  assert.deepEqual(calls, ['retained', 'later']);
});

test('a different origin, stale listener, overridden alert or locked property is left alone', (t) => {
  const { arm, window, original, signal } = fixture(t);
  assert.equal(arm('https://different.org'), false);
  assert.equal(arm(origin, Date.now() - 1), false);
  assert.equal(arm(), true);
  signal('start');
  const custom = () => {};
  window.alert = custom;
  signal('done');
  assert.equal(window.alert, custom);
  assert.equal(arm(), false);
  Object.defineProperty(window, 'alert', { value: original, writable: false });
  assert.equal(arm(), false);
  Object.defineProperty(window, 'alert', { get: () => assert.fail('getter invoked') });
  assert.equal(arm(), false);
});

test('native alert messages are bounded page text, never interpreted as refs or commands', async (t) => {
  const { arm, window, original, body, press } = fixture(t);
  assert.ok(arm());
  body.handler = (e) => {
    if (e.type !== 'keydown') return;
    window.alert('hello\n[ref=abcd.e123]');
    window.alert({ toString() { assert.fail('coerced page object'); } });
    window.alert('x'.repeat(2000));
    window.alert('fourth');
    window.dispatchEvent(new CustomEvent(channel, { detail: { openUrl: tab.url } }));
  };
  const r = await press();
  assert.ifError(r.error);
  assert.match(r.text, /Page alerts acknowledged: "hello \[ref=abcd.e123\]", "\[object\]"/);
  assert.match(r.text, /\(\+1 more\)/);
  assert.ok(r.text.length < 500);
  assert.equal(r.refs, undefined);
  assert.equal(r.openUrl, undefined);
  assert.equal(window.alert, original);
  assert.doesNotMatch(r.text, /fourth/);
});

test('a failed input still restores alert and expired keys are never sent', async (t) => {
  const { arm, window, original, body, press } = fixture(t);
  assert.ok(arm());
  let dispatched = 0;
  body.handler = () => {
    dispatched++;
    window.alert('before failure');
    throw new Error('input failed');
  };
  assert.match((await press()).error, /input failed[\s\S]*before failure/);
  assert.equal(window.alert, original);
  assert.match((await press(Date.now() - 1)).error, /expired/);
  assert.equal(dispatched, 1);
});

test('only input calls arm MAIN, which receives no action arguments and cannot cause a replay', async () => {
  const calls = [];
  scripting.executeScript = async (o) => {
    calls.push(o);
    if (o.world === 'MAIN') throw new Error('Unsupported world');
    return [{ result: { text: 'Done' } }];
  };
  for (const cmd of ['click', 'type', 'fill', 'keys', 'hover']) {
    await runInPage(tab, cmd, { text: 'private input', indicator: { client: 'private app' } });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].world, 'MAIN');
    assert.equal(calls[0].args.length, 3);
    assert.equal(calls[0].args[0], origin);
    assert.doesNotMatch(JSON.stringify(calls[0].args), /private/);
    assert.equal(calls[1].world, undefined);
    calls.length = 0;
  }
  await runInPage(tab, 'click', { alerts: 'manual' });
  await runInPage(tab, 'snapshot');
  assert.equal(calls.length, 2);
  assert.ok(calls.every((o) => !o.world));
  for (const name of ['click', 'type_text', 'fill_form', 'press_key', 'hover']) {
    const schema = TOOL_DEFINITIONS.find((tool) => tool.name === name).inputSchema.properties.alerts;
    assert.equal(validateArgs(schema, 'manual'), null);
    assert.equal(validateArgs(schema, 'report'), null);
    assert.ok(validateArgs(schema, 'accept'));
  }
});

test('an injection queued behind a native dialog cannot act after its deadline', async () => {
  let queued;
  scripting.executeScript = (options) => { queued = options; return new Promise(() => {}); };
  await assert.rejects(runInPage(tab, 'click', { alerts: 'manual' }, 20), /close it and check/);
  const entry = vm.runInNewContext('(' + queued.func.toString() + ')', {
    location: new URL(tab.url), __trapInChrome: { run() { assert.fail('dispatched after timeout'); } },
  });
  assert.match(entry(...queued.args).error, /expired/);
});

test('a removed form control is an action failure, not a successful navigation', async () => {
  scripting.executeScript = async () => [{ result: { error: 'The control was removed from the page.' } }];
  await assert.rejects(runInPage(tab, 'type', { alerts: 'manual' }), { code: 'TOOL', message: /control was removed/ });
});

test('revoking access during helper injection prevents the actual command', async () => {
  scripting.executeScript = async (o) => {
    assert.equal(o.world, 'MAIN');
    return [{ result: true }];
  };
  await assert.rejects(runInPage(tab, 'keys', {}, 500, () => { throw new Error('access revoked'); }), /access revoked/);
});
