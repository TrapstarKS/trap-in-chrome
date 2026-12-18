/** WebExtension API namespace: `browser` on Firefox, `chrome` on Chromium. Both are promise based here. */
export const ext = globalThis.browser ?? globalThis.chrome;
export const action = ext.action ?? ext.browserAction;
export const hasTabGroups = Boolean(ext.tabs?.group && ext.tabGroups?.update);
export const VERSION = ext.runtime.getManifest().version;

export class ToolError extends Error {
  constructor(message, code = 'TOOL') {
    super(message);
    this.code = code;
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new ToolError(message, 'TIMEOUT')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
