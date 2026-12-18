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
const { captureTab } = await import('../extension/src/bg/capture.js');
const { runInPage } = await import('../extension/src/bg/page.js');

test('a tab switch invalidates a pending screenshot and removes the listener', async () => {
  await assert.rejects(captureTab(tab), /active tab or page changed/);
  assert.equal(listeners.size, 0);
});

test('a page command requires the origin that received consent', async () => {
  const oldTab = { ...tab, url: 'https://other.example.org/' };
  await assert.rejects(runInPage(oldTab, 'snapshot'), /site changed/);
});
