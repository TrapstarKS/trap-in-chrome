import assert from 'node:assert/strict';
import { test } from 'node:test';

const tab = { id: 8, windowId: 2, active: true, url: 'https://example.org/' };
const listeners = new Set();
let onUpdated, onRemoved;
globalThis.location = new URL(tab.url);
const viewport = { url: tab.url, doc: '1234', width: 2010, height: 1001, scrollX: 0, scrollY: 0 };
globalThis.__trapInChrome = { run: () => viewport };
globalThis.browser = {
  runtime: { getManifest: () => ({ version: 'test' }) },
  windows: { get: async () => ({ state: 'normal' }) },
  scripting: { executeScript: async ({ func, args }) => [{ result: func(...args) }] },
  tabs: {
    get: async () => tab,
    onUpdated: { addListener: (fn) => { onUpdated = fn; } },
    onRemoved: { addListener: (fn) => { onRemoved = fn; } },
    onActivated: {
      addListener: (fn) => listeners.add(fn),
      removeListener: (fn) => listeners.delete(fn),
    },
    captureVisibleTab: async (windowId) => {
      // Switch away and back before the capture promise resolves.
      for (const tabId of [9, tab.id]) {
        for (const notify of listeners) notify({ windowId, tabId });
      }
      return 'discard this image';
    },
  },
};
const { captureTab, checkClip, clampToViewport, toCssPoint } = await import('../extension/src/bg/capture.js');
const { runInPage } = await import('../extension/src/bg/page.js');

// Skip real cooldown and repaint delays. Keep the longer page-command timeouts intact.
function skipDelays(t, onWait) {
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms > 600) return timer(fn, ms, ...args);
    onWait?.(ms);
    return timer(fn, 0, ...args);
  });
}

test('a tab switch invalidates a pending screenshot and removes the listener', async () => {
  await assert.rejects(captureTab(tab), /active tab or page changed/);
  assert.equal(listeners.size, 0);
});

test('a failed measurement or empty crop restores the indicator and skips capture', async (t) => {
  skipDelays(t);
  const states = [];
  t.mock.method(globalThis.__trapInChrome, 'run', (cmd, { hideIndicator }) => {
    states.push(hideIndicator);
    if (states.length === 1) throw new Error('layout unavailable');
    return viewport;
  });
  const capture = t.mock.method(browser.tabs, 'captureVisibleTab');
  await assert.rejects(captureTab(tab), /layout unavailable/);
  await assert.rejects(captureTab(tab, { clip: { x: 3000, y: 0, width: 10, height: 10 } }), /outside the viewport/);
  assert.deepEqual(states, [true, false, true, false]);
  assert.equal(capture.mock.callCount(), 0);
  assert.equal(listeners.size, 0);
});

test('reloading the same URL during capture discards the image', async (t) => {
  skipDelays(t);
  t.mock.method(browser.tabs, 'captureVisibleTab', async () => {
    onUpdated(tab.id, { status: 'loading' });
    return 'discard this image';
  });
  await assert.rejects(captureTab(tab), /active tab or page changed/);
  assert.equal(listeners.size, 0);
});

function mockImage(t) {
  const bitmap = { width: 2513, height: 1251, close: t.mock.fn() };
  const drawImage = t.mock.fn();
  globalThis.createImageBitmap = async () => bitmap;
  globalThis.OffscreenCanvas = class {
    getContext() { return { drawImage }; }
    async convertToBlob() { return new Blob(['test image']); }
  };
  t.after(() => {
    delete globalThis.createImageBitmap;
    delete globalThis.OffscreenCanvas;
  });
  const capture = t.mock.method(browser.tabs, 'captureVisibleTab', async () => 'data:image/png;base64,');
  return { bitmap, drawImage, capture };
}

test('Stop stays visible during the cooldown and prevents another measurement or capture', async (t) => {
  const { capture } = mockImage(t);
  const run = t.mock.method(globalThis.__trapInChrome, 'run');
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let paused = false;
  skipDelays(t, (ms) => {
    if (capture.mock.callCount() === 1 && ms === 600) paused = true;
  });
  await captureTab(tab);
  await assert.rejects(captureTab(tab, { ref: '1234.e1', isPaused: () => paused }), { code: 'PAUSED' });
  assert.deepEqual(run.mock.calls.map(({ arguments: [cmd, args] }) => [cmd, args.hideIndicator]), [['viewport', true], ['viewport', false]]);
  assert.equal(capture.mock.callCount(), 1);
  assert.equal(listeners.size, 0);
});

test('pausing just before or during capture restores the indicator and returns no image', async (t) => {
  skipDelays(t);
  let paused = false;
  const states = [];
  const options = { isPaused: () => paused };
  t.mock.method(globalThis.__trapInChrome, 'run', (cmd, { hideIndicator }) => {
    states.push(hideIndicator);
    if (states.length === 1) paused = true;
    return viewport;
  });
  const capture = t.mock.method(browser.tabs, 'captureVisibleTab', async () => {
    paused = true;
    return 'discard this image';
  });
  await assert.rejects(captureTab(tab, options), { code: 'PAUSED' });
  assert.equal(capture.mock.callCount(), 0);
  paused = false;
  await assert.rejects(captureTab(tab, options), { code: 'PAUSED' });
  assert.equal(capture.mock.callCount(), 1);
  assert.deepEqual(states, [true, false, true, false]);
  assert.equal(listeners.size, 0);
});

test('a ref from another document or an empty viewport cannot produce a screenshot', async (t) => {
  skipDelays(t);
  const states = [];
  t.mock.method(globalThis.__trapInChrome, 'run', (cmd, { hideIndicator }) => {
    if (cmd === 'rect') return { doc: 'old1', x: 0, y: 0, width: 30, height: 30 };
    states.push(hideIndicator);
    return states.length === 3 ? { ...viewport, width: 0 } : viewport;
  });
  const capture = t.mock.method(browser.tabs, 'captureVisibleTab');
  await assert.rejects(captureTab(tab, { ref: 'old1.e1' }), /fresh ref/);
  await assert.rejects(captureTab(tab), /no visible area/);
  assert.deepEqual(states, [true, false, true, false]);
  assert.equal(capture.mock.callCount(), 0);
  assert.equal(listeners.size, 0);
});

test('drawing failures close the bitmap, and navigation while encoding cannot revive old coordinates', async (t) => {
  skipDelays(t);
  const { bitmap, drawImage } = mockImage(t);
  const clip = { x: 12, y: 25, width: 200, height: 100 };
  drawImage.mock.mockImplementationOnce(() => { throw new Error('drawing failed'); });
  await assert.rejects(captureTab(tab, { clip }), /drawing failed/);
  assert.equal(bitmap.close.mock.callCount(), 1);
  t.mock.method(OffscreenCanvas.prototype, 'convertToBlob', async () => {
    onUpdated(tab.id, { status: 'loading' });
    return new Blob(['obsolete image']);
  });
  await assert.rejects(captureTab(tab, { clip }), /page changed/);
  assert.equal(bitmap.close.mock.callCount(), 2);
  assert.deepEqual(toCssPoint(tab.id, 5, 10), { x: 5, y: 10 });
  assert.equal(listeners.size, 0);
});

test('clipped image coordinates follow the rounded pixel dimensions and expire on navigation or close', async (t) => {
  skipDelays(t);
  const { bitmap, drawImage } = mockImage(t);
  const clip = { x: 16, y: 20, width: 1900, height: 660 };
  await captureTab(tab, { clip });
  assert.equal(bitmap.close.mock.callCount(), 1);
  const [, sx, sy, sw, sh, , , outW, outH] = drawImage.mock.calls[0].arguments;
  assert.deepEqual([sx, sy, sw, sh, outW, outH], [20, 25, 2375, 825, 1568, 545]);
  const point = () => toCssPoint(tab.id, outW / 2, outH / 2);
  const center = point();
  assert.ok(Math.abs(center.x - (sx + sw / 2) * viewport.width / bitmap.width) < 1e-6);
  assert.ok(Math.abs(center.y - (sy + sh / 2) * viewport.height / bitmap.height) < 1e-6);
  onUpdated(tab.id, { title: 'New title' });
  onRemoved(tab.id + 1);
  assert.deepEqual(point(), center);
  onUpdated(tab.id, { url: 'https://example.org/next' });
  assert.deepEqual(point(), { x: outW / 2, y: outH / 2 });
  await captureTab(tab, { clip });
  assert.deepEqual(point(), center);
  onRemoved(tab.id);
  assert.deepEqual(point(), { x: outW / 2, y: outH / 2 });
});

test('a page command requires the origin that received consent', async () => {
  const oldTab = { ...tab, url: 'https://other.example.org/' };
  await assert.rejects(runInPage(oldTab, 'snapshot'), /site changed/);
});

test('clip rectangles are checked and cut to the viewport', () => {
  assert.equal(checkClip(undefined), null);
  assert.deepEqual(checkClip({ x: 10, y: 20, width: 30, height: 40 }), { x: 10, y: 20, width: 30, height: 40 });
  assert.throws(() => checkClip({ x: 0, y: 0, width: 0, height: 5 }), /at least 1 CSS pixel/);
  assert.throws(() => checkClip({ x: 'a', y: 0, width: 5, height: 5 }), /clip\.x must be a number/);
  assert.throws(() => checkClip([1, 2, 3, 4]), /must be an object/);
  const vp = { width: 800, height: 600 };
  assert.deepEqual(clampToViewport({ x: 10, y: 10, width: 100, height: 50 }, vp), { x: 10, y: 10, width: 100, height: 50, clipped: false });
  assert.deepEqual(clampToViewport({ x: -20, y: 550, width: 100, height: 100 }, vp), { x: 0, y: 550, width: 80, height: 50, clipped: true });
  assert.equal(clampToViewport({ x: 900, y: 0, width: 50, height: 50 }, vp), null);
});

test('focus false refuses a tab that is not showing instead of switching to it', async () => {
  await assert.rejects(captureTab({ ...tab, active: false }, { focus: false }), /another tab is in front of it.*focus:true/);
});
