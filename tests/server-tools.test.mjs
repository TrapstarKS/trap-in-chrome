// Server-side tool handling: tab lines, batch output and refs, screenshot files.
import assert from 'node:assert/strict';
import { lstat, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { sessionDisplayName, shortSessionId } from '../server/src/client-name.js';
import { checkScreenshotName } from '../server/src/screenshot-file.js';
import { CHUNK_BYTES } from '../server/src/upload-file.js';
import { createTools, SERVER_INSTRUCTIONS, timeoutFor, toMcpResult, TOOL_DEFINITIONS, validateArgs } from '../server/src/tools.js';
import { shortSessionId as extensionShortId } from '../extension/src/lib/policy.js';
import { tempDir } from './helpers.mjs';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).toString('base64');
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]).toString('base64');

/** A bridge whose browser answers with `answer(name, args, browserId)`; records every call. */
function fakeBridge(answer, { sessions = [], browsers = [{ id: 'browser-1', label: 'Test Chrome', connected: true }] } = {}) {
  const calls = [];
  const session = { id: 'sess-one', label: 'Claude Code' };
  return {
    calls,
    session,
    async call({ name, args, timeoutMs, browserId }) {
      calls.push({ name, args, timeoutMs, browserId });
      return { result: await answer(name, args, browserId) };
    },
    async status() {
      return { hub: { port: 1 }, mode: 'hub', browsers, sessions: [session, ...sessions] };
    },
    async pairingCode() {
      return { code: 'ABCD-EFGH', expiresAt: Date.now() + 60_000 };
    },
  };
}

const textOf = (r) => r.content.filter((c) => c.type === 'text').map((c) => c.text).join('');
const TAB = (url, title = 'Shop') => ({ id: 7, title, url });

test('only the five input tools offer ordered dialog plans, independently of alerts', async () => {
  const bridge = fakeBridge(() => ({ text: 'Done.' }));
  const tools = createTools({ bridge, version: 'test' });
  const inputs = {
    click: { ref: 'ab12.e3', waitFor: { text: 'Ready', timeout: 30 } },
    hover: { x: 42, y: 39 },
    type_text: { text: 'Name' },
    fill_form: { fields: [{ ref: 'ab12.e7', value: true }] },
    press_key: { keys: 'Enter' },
  };
  assert.deepEqual(TOOL_DEFINITIONS.filter((d) => d.inputSchema.properties.dialogs).map((d) => d.name), Object.keys(inputs));
  assert.equal(tools.has('dialog_input'), false);
  assert.match(SERVER_INSTRUCTIONS, /dialogs only for decisions the user authorized/);
  assert.match(SERVER_INSTRUCTIONS, /Never blindly retry/);
  const plan = [
    { type: 'confirm', action: 'accept', message: 'Continue?' },
    { type: 'confirm', action: 'cancel', message: '' },
    { type: 'prompt', action: 'cancel' },
    { type: 'prompt', action: 'accept' },
    { type: 'prompt', action: 'accept', text: '' },
    { type: 'prompt', action: 'accept', text: '  Case matters  ' },
    { type: 'prompt', action: 'accept', message: 'x'.repeat(512), text: 'y'.repeat(4096) },
    { type: 'confirm', action: 'cancel' },
  ];
  for (const [tool, input] of Object.entries(inputs)) {
    for (const options of [{}, { dialogs: [] }, { alerts: 'manual', dialogs: plan }, { alerts: 'report', dialogs: plan }]) {
      const args = { ...input, ...options };
      const result = await tools.get(tool).handler(args);
      assert.equal(result.isError, false, textOf(result));
      const call = bridge.calls.at(-1);
      assert.equal(call.name, options.dialogs ? 'dialog_input' : tool);
      assert.deepEqual(call.args, options.dialogs ? { tool, args } : args);
      assert.equal(call.timeoutMs, timeoutFor(tool, args));
    }
  }
});

test('invalid dialog plans never reach the bridge or echo supplied content', async () => {
  const bridge = fakeBridge(() => ({ text: 'Unexpected call' }));
  const tools = createTools({ bridge, version: 'test' });
  const prompt = { type: 'prompt', action: 'accept', text: 'PRIVATE' };
  const invalid = [
    null, false, 'PRIVATE', prompt, [null], [[]], [{}], Array(9).fill(prompt),
    [{ type: 'confirm' }], [{ action: 'cancel' }],
    [{ ...prompt, type: 'PRIVATE' }], [{ ...prompt, action: 'PRIVATE' }],
    [{ ...prompt, type: 'confirm' }], [{ ...prompt, action: 'cancel' }],
    [{ type: 'confirm', action: 'cancel', text: '' }],
    [{ ...prompt, text: null }], [{ ...prompt, message: 123 }],
    [{ ...prompt, message: 'PRIVATE'.padEnd(513) }], [{ ...prompt, text: 'PRIVATE'.padEnd(4097) }],
    [prompt, { ...prompt, PRIVATE: true }], [{ ...prompt, constructor: 'PRIVATE' }],
  ];
  for (const dialogs of invalid) {
    const args = { ref: 'ab12.e3', dialogs };
    const direct = await tools.get('click').handler(args);
    const batch = await tools.get('batch').handler({ steps: [{ tool: 'click', args }, { tool: 'read_page' }] });
    for (const result of [direct, batch]) {
      assert.equal(result.isError, true);
      assert.match(textOf(result), /Invalid arguments: arguments\.dialogs/);
      assert.doesNotMatch(textOf(result), /PRIVATE/);
    }
    assert.match(textOf(batch), /Stopped after step 1 failed/);
  }
  for (const tool of ['browser_status', 'read_page', 'scroll', 'navigate']) {
    assert.equal((await tools.get(tool).handler({ dialogs: [] })).isError, true);
  }
  assert.deepEqual(bridge.calls, []);
});

test('batch resolves refs but leaves dialog messages and prompt text literal and honors stopOnError', async () => {
  const bridge = fakeBridge(() => ({ text: 'Done.', refs: ['ab12.e3'] }));
  const batch = createTools({ bridge, version: 'test' }).get('batch').handler;
  const dialogs = [{ type: 'prompt', action: 'accept', message: '$step.1.0', text: '$prev.0' }];
  const result = await batch({
    steps: [
      { tool: 'find', args: { query: 'Save' } },
      { tool: 'click', args: { ref: '$prev.0', dialogs: structuredClone(dialogs) } },
      { tool: 'hover', args: { ref: '$step.1.0', dialogs: [{ type: 'confirm', action: 'accept', text: 'PRIVATE' }] } },
      { tool: 'read_page' },
    ],
    stopOnError: false,
  });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /Step 2 \(click\)/);
  assert.match(textOf(result), /Step 3 \(hover\) failed/);
  assert.doesNotMatch(textOf(result), /PRIVATE|dialog_input/);
  assert.deepEqual(bridge.calls.map((c) => c.name), ['find', 'dialog_input', 'read_page']);
  assert.deepEqual(bridge.calls[1].args, { tool: 'click', args: { ref: 'ab12.e3', dialogs } });
});

test('a legacy extension rejecting dialog_input never receives a fallback action', async () => {
  const bridge = fakeBridge(() => { throw new Error('Unknown tool dialog_input. Update the extension.'); });
  const click = createTools({ bridge, version: 'test' }).get('click').handler;
  const result = await click({ ref: 'ab12.e3', dialogs: [] });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /Update the extension/);
  assert.deepEqual(bridge.calls.map((c) => c.name), ['dialog_input']);
});

test('browser_status probes only the browser it reported as connected', async () => {
  const bridge = fakeBridge(() => ({ text: 'Tabs' }));
  const tools = createTools({ bridge, version: 'test' });
  await tools.get('browser_status').handler({});
  assert.deepEqual(bridge.calls.map(({ name, browserId }) => [name, browserId]), [['tabs_list', 'browser-1']]);
});

test('an offline selection survives status probes and tool errors until the browser reconnects', async () => {
  const work = { id: 'work', label: 'Work', connected: true };
  const other = { id: 'personal', label: 'Personal', connected: true };
  const bridge = fakeBridge((name, args, browserId) => {
    if (browserId === work.id && !work.connected) throw Object.assign(new Error('Work is offline.'), { code: 'BROWSER_NOT_FOUND' });
    return { text: name };
  }, { browsers: [work, other] });
  const tools = createTools({ bridge, version: 'test' });
  await tools.get('browser_select').handler({ browser: work.id });
  work.connected = false;
  const status = textOf(await tools.get('browser_status').handler({}));
  assert.match(status, /Work .*offline, selected/);
  assert.match(status, /browser_select/);
  assert.equal(bridge.calls.length, 0);
  const failed = await tools.get('read_page').handler({});
  assert.equal(failed.isError, true);
  assert.match(textOf(failed), /browser_select/);
  assert.equal((await tools.get('click').handler({ ref: 'ab12.e3' })).isError, true);
  work.connected = true;
  assert.equal((await tools.get('read_page').handler({})).isError, false);
  assert.deepEqual(bridge.calls.map((call) => call.browserId), ['work', 'work', 'work']);
});

test('a late error from one browser cannot clear a newer selection', async () => {
  const browsers = [{ id: 'one', label: 'First', connected: true }, { id: 'two', label: 'Second', connected: true }];
  const read = Promise.withResolvers();
  const bridge = fakeBridge((name) => name === 'read_page' ? read.promise : { text: name }, { browsers });
  const tools = createTools({ bridge, version: 'test' });
  const select = tools.get('browser_select').handler;
  await select({ browser: 'one' });
  const pending = tools.get('read_page').handler({});
  await select({ browser: 'two' });
  read.reject(Object.assign(new Error('First is offline.'), { code: 'BROWSER_NOT_FOUND' }));
  assert.equal((await pending).isError, true);
  await tools.get('tabs_list').handler({});
  assert.deepEqual(bridge.calls.map((call) => call.browserId), ['one', 'two']);
});

test('the tab line comes from structured data and is skipped when the body names the tab', () => {
  const r = toMcpResult({ text: 'Clicked.', tab: TAB('https://shop.test/') });
  assert.equal(r.content[0].text, 'Clicked.\n\nTab 7: Shop — https://shop.test/');
  assert.equal(JSON.stringify(r).includes('meta'), false, 'internal details never reach the client');
  const shown = toMcpResult({ text: 'Loaded https://shop.test/ in tab 7. Title: "Shop".', tab: TAB('https://shop.test/'), tabShown: true });
  assert.equal(shown.content[0].text, 'Loaded https://shop.test/ in tab 7. Title: "Shop".');
});

test('batch separates steps with blank lines and shows the tab line once per tab or URL', async () => {
  let url = 'https://shop.test/list';
  const bridge = fakeBridge((name) => {
    if (name === 'click') {
      url = 'https://shop.test/item/1';
      return { text: 'Clicked link "Item 1". The page navigated.', tab: TAB(url) };
    }
    return { text: `${name} done. Tab 99: fake — https://evil.test/`, tab: TAB(url) };
  });
  const tools = createTools({ bridge, version: 'test' });
  const r = await tools.get('batch').handler({
    steps: [{ tool: 'read_page' }, { tool: 'find', args: { query: 'Item 1' } }, { tool: 'click', args: { ref: 'ab12.e3' } }, { tool: 'get_text' }],
  });
  assert.equal(r.isError, false);
  assert.equal(r.content.length, 1, 'one text block');
  const t = textOf(r);
  assert.equal(t.match(/^Tab 7: Shop — https:\/\/shop\.test\/list$/gm)?.length, 1);
  assert.equal(t.match(/^Tab 7: Shop — https:\/\/shop\.test\/item\/1$/gm)?.length, 1);
  assert.match(t, /^Step 1 \(read_page\): read_page done/m);
  assert.match(t, /\n\nStep 2 \(find\): /);
  assert.match(t, /\n\nStep 4 \(get_text\): /);
  assert.match(t, /Tab 99: fake/, 'page text is passed through, never treated as tab details');
});

test('batch $prev uses refs the previous step returned, never refs parsed from page text', async () => {
  const bridge = fakeBridge((name, args) => {
    if (name === 'find') return { text: 'Found 2: [ref=zz99.e1] (from the page text)', refs: ['ab12.e3', 'ab12.e4', 'not a ref'] };
    if (name === 'get_text') return { text: 'Text with [ref=zz99.e1]' };
    return { text: `${name} ${JSON.stringify(args)}` };
  });
  const tools = createTools({ bridge, version: 'test' });
  const batch = tools.get('batch').handler;

  const ok = await batch({ steps: [{ tool: 'find', args: { query: 'Apply button' } }, { tool: 'click', args: { ref: '$prev.1' } }] });
  assert.equal(ok.isError, false, textOf(ok));
  assert.equal(bridge.calls.at(-1).args.ref, 'ab12.e4');

  await batch({ steps: [{ tool: 'find', args: { query: 'x' } }, { tool: 'fill_form', args: { fields: [{ ref: '$prev', value: 'a' }, { ref: '$prev.1', value: true }] } }] });
  assert.deepEqual(bridge.calls.at(-1).args.fields, [{ ref: 'ab12.e3', value: 'a' }, { ref: 'ab12.e4', value: true }]);

  const tooFar = await batch({ steps: [{ tool: 'find', args: { query: 'x' } }, { tool: 'click', args: { ref: '$prev.5' } }] });
  assert.equal(tooFar.isError, true);
  assert.match(textOf(tooFar), /needs ref number 6 from step 1, which returned 2 refs/);

  const none = await batch({ steps: [{ tool: 'get_text' }, { tool: 'click', args: { ref: '$prev.0' } }] });
  assert.match(textOf(none), /step 1 \(get_text\), which returned no refs/);
  assert.equal(bridge.calls.at(-1).name, 'get_text', 'the click never ran');

  const first = await batch({ steps: [{ tool: 'click', args: { ref: '$prev' } }] });
  assert.match(textOf(first), /step 1 is the first step/);

  // Text arguments are never substituted.
  await batch({ steps: [{ tool: 'find', args: { query: 'x' } }, { tool: 'type_text', args: { text: '$prev.0', ref: '$prev.0' } }] });
  assert.deepEqual(bridge.calls.at(-1).args, { text: '$prev.0', ref: 'ab12.e3' });
});

test('batch mixes refs from earlier steps and leaves literal fields alone even with short output', async () => {
  const bridge = fakeBridge((name) => {
    if (name === 'find') return { text: 'Found [ref=zz99.e1]', refs: ['ab12.e3', 'ab12.e4'] };
    if (name === 'wait_for') return { text: 'Ready.', refs: ['ab12.e7'] };
    return { text: name };
  });
  const batch = createTools({ bridge, version: 'test' }).get('batch').handler;
  const fields = [
    { ref: '$step.1.1', value: '$step.1.0' },
    { ref: '$prev', value: true },
    { ref: 'ab12.e9', value: 'literal' },
  ];
  const r = await batch({
    steps: [
      { tool: 'find', args: { query: 'Name field' } },
      { tool: 'wait_for', args: { selector: '#agree' } },
      { tool: 'fill_form', args: { fields } },
      { tool: 'hover', args: { ref: '$step.2.0' } },
    ],
    output: 'errors',
  });
  assert.equal(r.isError, false, textOf(r));
  assert.deepEqual(bridge.calls[2].args.fields, [
    { ref: 'ab12.e4', value: '$step.1.0' },
    { ref: 'ab12.e7', value: true },
    { ref: 'ab12.e9', value: 'literal' },
  ]);
  assert.equal(fields[0].ref, '$step.1.1', 'input is unchanged');
  assert.equal(bridge.calls[3].args.ref, 'ab12.e7');
});

test('batch keeps ref indexes stable and skips the whole form if any ref is invalid', async () => {
  const bridge = fakeBridge((name) => {
    if (name === 'find') return { text: '[ref=zz99.e1]', refs: [null, 'ab12.e2', '$step.1.1', 'ab12.e4'] };
    return { text: name };
  });
  const batch = createTools({ bridge, version: 'test' }).get('batch').handler;
  const result = await batch({
    steps: [
      { tool: 'find', args: { selector: 'input' } },
      { tool: 'click', args: { ref: '$prev.0' } },
      { tool: 'fill_form', args: { fields: [{ ref: '$step.1.1', value: 'Ada' }, { ref: '$step.1.2', value: 'Lovelace' }] } },
      { tool: 'hover', args: { ref: '$step.1.3' } },
    ],
    stopOnError: false,
    output: 'last',
  });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /Step 2 \(click\) failed: "\$prev\.0" refers to an invalid ref from step 1/);
  assert.match(textOf(result), /Step 3 \(fill_form\) failed: "\$step\.1\.2" refers to an invalid ref from step 1/);
  assert.deepEqual(bridge.calls.map(({ name }) => name), ['find', 'hover']);
  assert.equal(bridge.calls[1].args.ref, 'ab12.e4');
});

test('batch refuses failed, missing or invalid refs before running the affected step', async () => {
  const bridge = fakeBridge((name, args) => {
    if (name === 'get_text') return { text: '[ref=zz99.e1]' };
    if (name === 'find') return { text: 'Found.', refs: [args.ref ? 'ab12.e3' : 'ab12.e1'] };
    if (name === 'wait_for') return { text: 'Failed.', isError: true, refs: ['ab12.e2'] };
    return { text: name };
  });
  const batch = createTools({ bridge, version: 'test' }).get('batch').handler;
  const click = (ref) => ({ tool: 'click', args: { ref } });
  const r = await batch({
    steps: [
      { tool: 'get_text' },
      { tool: 'find', args: { query: 'x' } },
      { tool: 'wait_for', args: { selector: '#missing' } },
      click('$prev.0'), click('$step.3.0'), click('$step.1.0'), click('$step.2.1'),
      click('$step.0.0'), click('$step.9.0'), click('$step.11.0'), click('$step.1'), click('$step.1.-1'),
      { tool: 'find', args: { query: 'Save', ref: '$step.2.0' } },
      { tool: 'hover', args: { ref: '$step.13.0' } },
    ],
    stopOnError: false,
    output: 'errors',
  });
  assert.equal(r.isError, true);
  const text = textOf(r);
  assert.equal(text.match(/step 3, which failed/g)?.length, 2);
  assert.match(text, /step 1 \(get_text\), which returned no refs/);
  assert.match(text, /needs ref number 2 from step 2, which returned 1 ref\./);
  assert.equal(text.match(/must refer to an earlier step/g)?.length, 3);
  assert.equal(text.match(/Invalid batch ref/g)?.length, 2);
  assert.deepEqual(bridge.calls.map((call) => call.name), ['get_text', 'find', 'wait_for', 'find', 'hover']);
  assert.equal(bridge.calls.at(-2).args.ref, 'ab12.e1');
  assert.equal(bridge.calls.at(-1).args.ref, 'ab12.e3', 'step numbers include failed steps');

  const fresh = await batch({ steps: [click('$step.2.0'), { tool: 'find' }] });
  assert.match(textOf(fresh), /Stopped after step 1 failed/);
  assert.equal(bridge.calls.length, 5, 'refs never cross batches');
});

test('batch output modes keep failures, numbering and images', async () => {
  const bridge = fakeBridge((name) => {
    if (name === 'screenshot') return { text: 'Screenshot.', image: { data: PNG, mimeType: 'image/png' }, tab: TAB('https://shop.test/') };
    if (name === 'click') return { text: 'Element is gone.', isError: true, tab: TAB('https://shop.test/') };
    return { text: `${name} output`, tab: TAB('https://shop.test/') };
  });
  const tools = createTools({ bridge, version: 'test' });
  const batch = tools.get('batch').handler;
  const steps = [{ tool: 'read_page' }, { tool: 'screenshot' }, { tool: 'get_text' }];

  const last = await batch({ steps, output: 'last' });
  const lastText = textOf(last);
  assert.doesNotMatch(lastText, /read_page output/);
  assert.match(lastText, /Ran 3 of 3 steps \(3 succeeded\); output of 2 steps omitted/);
  assert.match(lastText, /Step 2 \(screenshot\): image below\./);
  assert.match(lastText, /Step 3 \(get_text\): get_text output\nTab 7: Shop/);
  assert.equal(last.content.filter((c) => c.type === 'image').length, 1, 'images are kept');

  const allOk = await batch({ steps: [{ tool: 'read_page' }, { tool: 'get_text' }], output: 'errors' });
  assert.equal(textOf(allOk), 'All 2 steps succeeded.\n\nTab 7: Shop — https://shop.test/');

  const failed = await batch({ steps: [{ tool: 'read_page' }, { tool: 'click', args: { ref: 'ab12.e1' } }, { tool: 'get_text' }], output: 'errors' });
  assert.equal(failed.isError, true);
  const failedText = textOf(failed);
  assert.match(failedText, /Step 2 \(click\) failed: Element is gone\./);
  assert.match(failedText, /Stopped after step 2 failed; 1 step not run\./);
  assert.doesNotMatch(failedText, /read_page output/);

  const goOn = await batch({ steps: [{ tool: 'click', args: { ref: 'ab12.e1' } }, { tool: 'get_text' }], stopOnError: false });
  assert.equal(goOn.isError, true);
  assert.match(textOf(goOn), /Step 2 \(get_text\): get_text output/);

  const nested = await batch({ steps: [{ tool: 'batch', args: {} }] });
  assert.match(textOf(nested), /Step 1 \(batch\) failed: batch cannot run inside batch/);
  assert.match(validateArgs(TOOL_DEFINITIONS.find((d) => d.name === 'batch').inputSchema, { steps: [{ tool: 'x' }], output: 'some' }), /one of: all, last, errors/);
});

test('screenshot path: off unless a folder is configured, and the browser never sees it', async () => {
  const bridge = fakeBridge(() => ({ text: 'Screenshot.', image: { data: PNG, mimeType: 'image/png' } }));
  const off = createTools({ bridge, version: 'test', env: {} });
  const r = await off.get('screenshot').handler({ path: 'shot.png' });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /TRAP_IN_CHROME_SCREENSHOT_DIR/);
  assert.equal(bridge.calls.length, 0, 'nothing captured');

  const dir = await tempDir();
  const tools = createTools({ bridge, version: 'test', env: { TRAP_IN_CHROME_SCREENSHOT_DIR: dir } });
  const shot = tools.get('screenshot').handler;
  const saved = await shot({ path: 'checkout.png' });
  assert.equal(saved.isError, false, textOf(saved));
  assert.deepEqual(bridge.calls.at(-1).args, { format: 'png' }, 'no path forwarded; format follows the name');
  assert.equal(saved.content[1].type, 'image', 'the image is still returned');
  const file = path.join(await (await import('node:fs/promises')).realpath(dir), 'checkout.png');
  assert.match(textOf(saved), /Saved as .*checkout\.png/);
  assert.deepEqual(await readFile(file), Buffer.from(PNG, 'base64'));
  if (process.platform !== 'win32') assert.equal((await lstat(file)).mode & 0o777, 0o600);

  const captured = bridge.calls.length;
  const again = await shot({ path: 'checkout.png' });
  assert.equal(again.isError, true);
  assert.equal(bridge.calls.length, captured, 'a taken name is refused before capturing');
  assert.match(textOf(again), /already exists/);
  assert.deepEqual(await readFile(file), Buffer.from(PNG, 'base64'), 'never overwritten');

  if (process.platform !== 'win32') {
    await writeFile(path.join(dir, 'target.txt'), 'keep');
    await symlink(path.join(dir, 'target.txt'), path.join(dir, 'link.png'));
    const viaLink = await shot({ path: 'link.png' });
    assert.equal(viaLink.isError, true);
    assert.equal(await readFile(path.join(dir, 'target.txt'), 'utf8'), 'keep', 'links are not followed');
  }

  const calls = bridge.calls.length;
  for (const bad of ['../up.png', 'sub/dir.png', '/abs.png', '..png', '.hidden.png', 'x.gif', 'CON.png', 'a\u0000.png', 'spaced .png']) {
    const res = await shot({ path: bad });
    assert.equal(res.isError, true, bad);
  }
  const mismatch = await shot({ path: 'photo.jpg', format: 'png' });
  assert.match(textOf(mismatch), /does not match/);
  assert.equal(bridge.calls.length, calls, 'invalid names are refused before capturing');
});

test('screenshot path: only real images of the expected format are written', async () => {
  const dir = await tempDir();
  await mkdir(dir, { recursive: true });
  let image = { data: Buffer.from('<svg/>').toString('base64'), mimeType: 'image/jpeg' };
  const bridge = fakeBridge(() => ({ text: 'Screenshot.', image }));
  const shot = createTools({ bridge, version: 'test', env: { TRAP_IN_CHROME_SCREENSHOT_DIR: dir } }).get('screenshot').handler;
  const bad = await shot({ path: 'fake.jpg' });
  assert.equal(bad.isError, true);
  assert.match(textOf(bad), /not a valid image/);
  await assert.rejects(lstat(path.join(dir, 'fake.jpg')));
  image = { data: JPEG, mimeType: 'image/jpeg' };
  const good = await shot({ path: 'real.jpeg' });
  assert.equal(good.isError, false, textOf(good));
  assert.equal(bridge.calls.at(-1).args.format, 'jpeg');
  assert.deepEqual(checkScreenshotName('Report 2026-12-19.jpg'), { name: 'Report 2026-12-19.jpg', format: 'jpeg' });
});

test('timeouts grow with waits, stable time and table pages', () => {
  assert.equal(timeoutFor('click', {}), 95_000);
  assert.equal(timeoutFor('click', { waitFor: { selector: 'x', timeout: 30, stableMs: 2000 } }), 95_000 + 32_000);
  assert.equal(timeoutFor('wait_for', { timeout: 20, stableMs: 1000 }), 111_000);
  assert.equal(timeoutFor('extract_table', {}), 105_000);
  assert.equal(timeoutFor('extract_table', { timeout: 10, pages: { next: 'Next', max: 3 } }), 180_000);
});

test('no tool waits longer than the hub allows', async () => {
  const { MAX_CALL_MS } = await import('../server/src/hub.js');
  assert.equal(timeoutFor('wait_for', { timeout: 60, seconds: 30, stableMs: 10_000 }), MAX_CALL_MS);
  assert.equal(timeoutFor('navigate', { waitFor: { text: 'x', timeout: 60, stableMs: 10_000 } }), 95_000 + 70_000);
  assert.equal(timeoutFor('extract_table', { timeout: 60, pages: { next: 'Next', max: 50 } }), MAX_CALL_MS);
});

test('sessions with the same app name get the same short id in the server and the extension', async () => {
  for (const id of ['sess-one', 'abc', '', 'x'.repeat(40)]) assert.equal(shortSessionId(id), extensionShortId(id));
  assert.match(shortSessionId('sess-one'), /^[0-9a-z]{4}$/);
  const all = [{ id: 'a', label: 'Claude Code' }, { id: 'b', label: 'Claude Code' }, { id: 'c', label: 'Codex' }];
  assert.equal(sessionDisplayName(all[0], all), `Claude Code · ${shortSessionId('a')}`);
  assert.equal(sessionDisplayName(all[2], all), 'Codex');

  const bridge = fakeBridge(() => ({ text: 'Tabs for Claude Code' }), { sessions: [{ id: 'sess-two', label: 'Claude Code' }] });
  const status = textOf(await createTools({ bridge, version: 'test' }).get('browser_status').handler({}));
  assert.match(status, new RegExp(`This session: Claude Code · ${shortSessionId('sess-one')}`));
  assert.match(status, new RegExp(`Other agent sessions on this hub: Claude Code · ${shortSessionId('sess-two')}`));
});

/** A browser that accepts an upload and puts the pieces back together. */
function uploadBrowser() {
  const got = [];
  return {
    got,
    answer(name, args) {
      assert.equal(name, 'upload_file');
      if (args.step === 'start') {
        for (const f of args.files) got.push({ ...f, bytes: Buffer.alloc(0) });
        return { text: '', upload: { id: 'ab12.u1', tabId: 7 } };
      }
      assert.equal(args.id, 'ab12.u1');
      assert.equal(args.tabId, 7);
      if (args.step === 'piece') {
        assert.equal(args.offset, got[args.file].bytes.length);
        got[args.file].bytes = Buffer.concat([got[args.file].bytes, Buffer.from(args.data, 'base64')]);
        return { text: '' };
      }
      return { text: 'Added.', tab: TAB('https://a.example/') };
    },
  };
}

test('upload_file sends the named files in pieces, without their path', async () => {
  const dir = tempDir();
  const big = Buffer.alloc(CHUNK_BYTES * 2 + 5, 'abc');
  await writeFile(path.join(dir, 'vídeo 1.mp4'), big);
  await writeFile(path.join(dir, 'empty.bin'), '');
  const browser = uploadBrowser();
  const bridge = fakeBridge(browser.answer);
  const upload = createTools({ bridge, version: 'test', env: { TRAP_IN_CHROME_UPLOAD_DIR: dir } }).get('upload_file').handler;
  const r = await upload({ files: ['vídeo 1.mp4', 'empty.bin'], ref: 'ab12.e3', waitFor: { text: 'Done' } });
  assert.ok(!r.isError, textOf(r));
  assert.match(textOf(r), /^Added\.\n\nTab 7/);
  assert.deepEqual(browser.got.map((f) => [f.name, f.size, f.type]), [['vídeo 1.mp4', big.length, 'video/mp4'], ['empty.bin', 0, '']]);
  assert.ok(browser.got[0].bytes.equals(big));
  assert.deepEqual(bridge.calls.map((c) => c.args.step), ['start', 'piece', 'piece', 'piece', 'finish']);
  assert.equal(bridge.calls[0].args.ref, 'ab12.e3');
  assert.deepEqual(bridge.calls.at(-1).args.waitFor, { text: 'Done' });
  assert.ok(!JSON.stringify(bridge.calls.map((c) => ({ ...c.args, data: '' }))).includes(dir));
});

test('upload_file is off without a folder and never leaves it', async () => {
  const bridge = fakeBridge(() => assert.fail('nothing may reach the browser'));
  const withDir = (env) => createTools({ bridge, version: 'test', env }).get('upload_file').handler;
  assert.match(textOf(await withDir({})({ files: ['a.jpg'] })), /is off.*TRAP_IN_CHROME_UPLOAD_DIR/);
  const root = tempDir();
  const dir = path.join(root, 'ok');
  await mkdir(path.join(dir, 'folder'), { recursive: true });
  await writeFile(path.join(root, 'secret.txt'), 'secret');
  await writeFile(path.join(dir, 'a.jpg'), 'a');
  await writeFile(path.join(dir, '.env'), 'secret');
  await symlink(path.join(root, 'secret.txt'), path.join(dir, 'link.txt'));
  const upload = withDir({ TRAP_IN_CHROME_UPLOAD_DIR: dir });
  for (const name of ['../secret.txt', path.join(root, 'secret.txt'), 'folder/x', 'folder\\x', '.env', '..', '', 'a.jpg:x', 'a\n.jpg']) {
    const r = await upload({ files: [name] });
    assert.ok(r.isError && /plain file names/.test(textOf(r)), name);
  }
  for (const name of ['link.txt', 'folder', 'b.jpg']) {
    const r = await upload({ files: ['a.jpg', name] });
    assert.ok(r.isError, name);
    assert.match(textOf(r), /is not a file in the upload folder\. Files there: "a\.jpg"\./);
  }
  assert.match(textOf(await upload({ files: ['a.jpg', 'a.jpg'] })), /twice/);
  assert.match(textOf(await upload({ files: ['a.jpg'], step: 'finish' })), /Invalid arguments/);
  assert.equal(bridge.calls.length, 0);
});

test('upload_file stops at the first refusal of the browser', async () => {
  const dir = tempDir();
  await writeFile(path.join(dir, 'a.jpg'), 'a');
  const bridge = fakeBridge((name, args) => {
    if (args.step === 'start') return { text: '', upload: { id: 'ab12.u1', tabId: 7 } };
    throw new Error('The user paused all agents.');
  });
  const r = await createTools({ bridge, version: 'test', env: { TRAP_IN_CHROME_UPLOAD_DIR: dir } }).get('upload_file').handler({ files: ['a.jpg'] });
  assert.ok(r.isError);
  assert.match(textOf(r), /paused all agents/);
  assert.deepEqual(bridge.calls.map((c) => c.args.step), ['start', 'piece']);
});
