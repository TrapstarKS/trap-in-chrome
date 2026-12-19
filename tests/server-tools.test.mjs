// Server-side tool handling: tab lines, batch output and $prev refs, screenshot files.
import assert from 'node:assert/strict';
import { lstat, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { sessionDisplayName, shortSessionId } from '../server/src/client-name.js';
import { checkScreenshotName } from '../server/src/screenshot-file.js';
import { createTools, substitutePrev, timeoutFor, toMcpResult, TOOL_DEFINITIONS, validateArgs } from '../server/src/tools.js';
import { shortSessionId as extensionShortId } from '../extension/src/lib/policy.js';
import { tempDir } from './helpers.mjs';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).toString('base64');
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]).toString('base64');

/** A bridge whose browser answers with `answer(name, args)`; records every call. */
function fakeBridge(answer, { sessions = [] } = {}) {
  const calls = [];
  const session = { id: 'sess-one', label: 'Claude Code' };
  return {
    calls,
    session,
    async call({ name, args, timeoutMs }) {
      calls.push({ name, args, timeoutMs });
      return { result: await answer(name, args) };
    },
    async status() {
      return { hub: { port: 1 }, mode: 'hub', browsers: [{ id: 'browser-1', label: 'Test Chrome', connected: true }], sessions: [session, ...sessions] };
    },
    async pairingCode() {
      return { code: 'ABCD-EFGH', expiresAt: Date.now() + 60_000 };
    },
  };
}

const textOf = (r) => r.content.filter((c) => c.type === 'text').map((c) => c.text).join('');
const TAB = (url, title = 'Shop') => ({ id: 7, title, url });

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

test('substitutePrev reports a failed previous step', () => {
  const r = substitutePrev({ ref: '$prev.0' }, { failed: true, refs: ['ab12.e1'], tool: 'find' }, 3);
  assert.match(r.error, /step 2, which failed/);
  assert.deepEqual(substitutePrev({ ref: 'ab12.e9' }, null, 1), { args: { ref: 'ab12.e9' } });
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
