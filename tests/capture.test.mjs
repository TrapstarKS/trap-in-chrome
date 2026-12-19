import assert from 'node:assert/strict';
import { test } from 'node:test';

const tab = { id: 8, windowId: 2, active: true, url: 'https://example.org/' };
const listeners = new Set();
globalThis.location = new URL(tab.url);
globalThis.__trapInChrome = { run: () => ({ url: tab.url }) };
globalThis.browser = {
  runtime: { getManifest: () => ({ version: 'test' }) },
  windows: { get: async () => ({ state: 'normal' }) },
  scripting: { executeScript: async ({ func, args }) => [{ result: func(...args) }] },
  tabs: {
    get: async () => tab,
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
const { captureTab, checkClip, clampToViewport } = await import('../extension/src/bg/capture.js');
const { runInPage } = await import('../extension/src/bg/page.js');

test('a tab switch invalidates a pending screenshot and removes the listener', async () => {
  await assert.rejects(captureTab(tab), /active tab or page changed/);
  assert.equal(listeners.size, 0);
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
