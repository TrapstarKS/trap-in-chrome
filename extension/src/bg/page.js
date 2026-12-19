import { ext, ToolError, withTimeout } from '../lib/ext.js';

/** Entry point serialized into the page. Must not reference anything outside itself. */
function contentEntry(cmd, args, approvedOrigin) {
  if (location.origin !== approvedOrigin) return { error: 'The site changed. Retry the tool to check site access.' };
  const agent = globalThis.__trapInChrome;
  if (!agent) return { __notInjected: true };
  return agent.run(cmd, args);
}

function friendly(err, tabId) {
  const msg = String(err?.message || err);
  if (/Cannot access|cannot be scripted|Missing host permission|extensions gallery|not allowed to access/i.test(msg)) {
    return new ToolError(`The browser does not allow extensions to access tab ${tabId} (${msg}). If site access was turned off for Trap in Chrome in the browser's extension settings, ask the user to allow it.`);
  }
  if (/No tab with id|Invalid tab ID/i.test(msg)) return new ToolError(`Tab ${tabId} no longer exists. Call tabs_list.`);
  // "Frame with ID 0 was removed." means the page navigated during the call; check it before
  // "Frame with ID 0 is showing error page", which also starts with the frame id.
  if (/unloaded|Frame .* removed|navigated|was removed|destroyed/i.test(msg)) {
    return new ToolError('The page navigated while the action ran. Read the page again.', 'NAVIGATED');
  }
  if (/error page/i.test(msg)) return new ToolError(`Tab ${tabId} shows a browser error page. Navigate to a working URL.`);
  return err instanceof ToolError ? err : new ToolError(msg);
}

async function exec(tabId, options) {
  const results = await ext.scripting.executeScript({ target: { tabId }, ...options });
  return results?.[0]?.result;
}

/**
 * Runs a page command in the tab's top frame, injecting the page agent on first use.
 * Timeouts usually mean the page is blocked by an alert or confirm dialog.
 */
export async function runInPage(tab, cmd, args = {}, timeoutMs = 15_000) {
  const tabId = tab.id;
  const command = { func: contentEntry, args: [cmd, args, new URL(tab.url).origin] };
  const timeoutMessage = `Tab ${tabId} did not respond within ${Math.round(timeoutMs / 1000)} s. A page dialog (alert, confirm, print) may be blocking it; ask the user to close it.`;
  try {
    let result = await withTimeout(exec(tabId, command), timeoutMs, timeoutMessage);
    if (result && result.__notInjected) {
      await withTimeout(exec(tabId, { files: ['content.js'] }), timeoutMs, timeoutMessage);
      result = await withTimeout(exec(tabId, command), timeoutMs, timeoutMessage);
    }
    if (result === undefined || result === null) throw new ToolError('The page did not return a result. It may still be loading; try again.');
    if (result.error) throw new ToolError(result.error);
    return result;
  } catch (err) {
    throw friendly(err, tabId);
  }
}

/** Serialized into the page: removes the indicator if the page agent is present. */
function hideEntry(paused) {
  const agent = globalThis.__trapInChrome;
  if (agent) agent.run('indicator', { state: 'hidden', paused: Boolean(paused) });
  return true;
}

/** Shows or updates the activity indicator in a tab the agent may use (injects the page agent). */
export function showIndicator(tab, update) {
  return runInPage(tab, 'indicator', update, 5_000);
}

/**
 * Hides the indicator in a tab, only while the tab still shows `origin` (where it was shown).
 * Never injects the page agent.
 */
export async function hideIndicator(tabId, origin, { paused = false } = {}) {
  if (!origin) return;
  const tab = await ext.tabs.get(tabId).catch(() => null);
  if (!tab?.url) return;
  try {
    if (new URL(tab.url).origin !== origin) return;
  } catch {
    return;
  }
  await withTimeout(ext.scripting.executeScript({ target: { tabId }, func: hideEntry, args: [paused] }), 5_000, 'timeout').catch(() => {});
}
