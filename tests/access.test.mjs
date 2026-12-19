// Tab and site access of the background tools, against a fake browser.
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { createFakeBrowser } from './fake-browser.mjs';

const fake = createFakeBrowser();
globalThis.browser = fake.api;

const { AgentState } = await import('../extension/src/bg/state.js');
const { SiteAccess } = await import('../extension/src/bg/sites.js');
const { Activity, IDLE_TEXT } = await import('../extension/src/bg/activity.js');
const { createTools } = await import('../extension/src/bg/tools.js');
const { hideIndicator, showIndicator } = await import('../extension/src/bg/page.js');
const { getNotice, getSettings, updateSettings } = await import('../extension/src/bg/store.js');

const AGENT = { id: 'session-a', label: 'Codex' };
const OTHER = { id: 'session-b', label: 'Claude Code' };

let paused = false;
const state = new AgentState();
await state.load();
const sites = new SiteAccess(state);
const activity = new Activity({ state, sites, show: showIndicator, hide: hideIndicator, isPaused: () => paused });
const tools = createTools({ state, sites, activity });
const run = (name, args = {}, session = AGENT) => tools.run(session, name, args);
const settle = () => new Promise((r) => setTimeout(r, 40));

// A browser the user already uses: two windows of tabs, a private window and a popup.
const main = fake.addWindow();
const docs = fake.addTab(main.id, { url: 'https://docs.example.com/guide', title: 'Guide' });
const mail = fake.addTab(main.id, { url: 'https://mail.example.org/inbox', title: 'Inbox (3)', active: true });
const newTab = fake.addTab(main.id, { url: 'chrome://newtab/' });
const second = fake.addWindow({ focused: false });
const shop = fake.addTab(second.id, { url: 'http://127.0.0.1:8080/cart', title: 'Cart', active: true });
const privateWin = fake.addWindow({ incognito: true, focused: false });
const secret = fake.addTab(privateWin.id, { url: 'https://private.example/', active: true });
const popupWin = fake.addWindow({ type: 'popup', focused: false });
const popupTab = fake.addTab(popupWin.id, { url: 'https://popup.example/', active: true });
fake.focus(main.id);

async function reset(settings = {}) {
  paused = false;
  await updateSettings({ siteMode: 'all', tabScope: 'all', allowedSites: [], blockedSites: [], ...settings });
  for (const s of Object.values(state.sessions)) s.currentTabId = null;
  activity.hideAll();
  fake.log.agent.length = 0;
  fake.log.windowsCreated.length = 0;
}

beforeEach(() => reset());
after(() => activity.hideAll());

test('a new install defaults to every site and every regular tab', async () => {
  const fresh = createFakeBrowser();
  const { migrateSettings } = await import('../extension/src/lib/policy.js');
  const { DEFAULT_SETTINGS } = await import('../extension/src/bg/store.js');
  assert.equal(DEFAULT_SETTINGS.siteMode, 'all');
  assert.equal(DEFAULT_SETTINGS.tabScope, 'all');
  assert.deepEqual(migrateSettings(undefined, DEFAULT_SETTINGS).settings, { ...DEFAULT_SETTINGS });
  assert.ok(fresh);
});

test('tabs_list shows pre-existing tabs across windows, without private, popup or browser pages', async () => {
  const r = await run('tabs_list');
  assert.match(r.text, /every regular tab in this browser; every website except sites the user blocked/);
  for (const tab of [docs, mail, shop]) assert.match(r.text, new RegExp(`\\[${tab.id}\\]`));
  for (const tab of [secret, popupTab, newTab]) assert.doesNotMatch(r.text, new RegExp(`\\[${tab.id}\\]`));
  assert.match(r.text, new RegExp(`\\[${mail.id}\\] Inbox \\(3\\) — https://mail.example.org/inbox \\(the user's tab, in front, window 1\\)`));
  assert.match(r.text, /window 2/);
  const filtered = await run('tabs_list', { query: 'cart' });
  assert.match(filtered.text, new RegExp(`\\[${shop.id}\\]`));
  assert.doesNotMatch(filtered.text, new RegExp(`\\[${docs.id}\\]`));
});

test('reading with no current tab uses the tab in front, with no prompt, and adopts it', async () => {
  const r = await run('read_page');
  assert.equal(r.isError, undefined);
  assert.match(r.text, /Outline of https:\/\/mail\.example\.org\/inbox/);
  assert.match(r.text, new RegExp(`used the user's active tab ${mail.id}`));
  assert.equal(fake.log.windowsCreated.length, 0, 'no site-access window');
  assert.equal(state.sessions[AGENT.id].currentTabId, mail.id);
  const snapshot = fake.agentCommands(mail.id).find((c) => c.cmd === 'snapshot');
  assert.deepEqual(snapshot.args.indicator, { client: 'Codex', action: 'Reading the page' });
  // Actions then go to the same tab.
  const click = await run('click', { ref: 'e1' });
  assert.match(click.text, /Clicked button "Go"/);
  assert.ok(fake.agentCommands(mail.id).some((c) => c.cmd === 'click'));
});

test('actions need a current tab; they do not fall back to the tab in front', async () => {
  await assert.rejects(run('click', { ref: 'e1' }), /No current tab/);
  await assert.rejects(run('type_text', { text: 'x' }), /No current tab/);
});

test('any regular tab works by id, in any window', async () => {
  const r = await run('get_text', { tabId: shop.id });
  assert.match(r.text, /Text of http:\/\/127\.0\.0\.1:8080\/cart/);
  const sel = await run('tab_select', { tabId: docs.id, focus: false });
  assert.match(sel.text, new RegExp(`Tab ${docs.id} is now the current tab`));
});

test('private windows, popup windows and browser pages stay out of reach', async () => {
  await assert.rejects(run('read_page', { tabId: secret.id }), /private window/);
  await assert.rejects(run('read_page', { tabId: popupTab.id }), /not in a regular browser window/);
  await assert.rejects(run('read_page', { tabId: newTab.id }), /Only http\(s\) pages/);
  assert.equal(fake.log.scripts.filter((s) => [secret.id, popupTab.id, newTab.id].includes(s.tabId)).length, 0);
});

test('blocked sites always win: hidden in tabs_list and never scripted', async () => {
  await reset({ blockedSites: ['mail.example.org'] });
  const list = await run('tabs_list');
  assert.match(list.text, new RegExp(`\\[${mail.id}\\] Blocked by the user; not available`));
  assert.doesNotMatch(list.text, /Inbox/);
  assert.doesNotMatch(list.text, /mail\.example\.org/);
  const before = fake.log.scripts.length;
  await assert.rejects(run('read_page', { tabId: mail.id }), /is blocked and cannot be used/);
  await assert.rejects(run('read_page'), /blocked/, 'the tab in front is blocked too');
  await assert.rejects(run('navigate', { url: 'https://mail.example.org/' }), /blocked/);
  assert.equal(fake.log.scripts.slice(before).filter((s) => s.tabId === mail.id).length, 0);
  assert.equal((await run('tabs_list', { query: 'inbox' })).text.includes(String(mail.id)), false, 'query does not match hidden titles');
});

test('explicit tab ids cannot select, replace or close blocked or browser pages', async () => {
  await reset({ blockedSites: ['mail.example.org'] });
  for (const tab of [mail, newTab]) {
    const error = tab === mail ? /^Tab \d+ is blocked and cannot be used\.$/ : /Only http\(s\) pages/;
    await assert.rejects(run('tab_select', { tabId: tab.id }), { message: error });
    await assert.rejects(run('navigate', { tabId: tab.id, url: 'https://example.org/' }), { message: error });
    await assert.rejects(run('tab_close', { tabId: tab.id, force: true }), { message: error });
    assert.ok(fake.tabs.has(tab.id));
  }
});

test('new agent tabs skip the focused private window', async () => {
  fake.focus(privateWin.id);
  try {
    await run('tab_open');
    const id = state.sessions[AGENT.id].currentTabId;
    assert.equal(fake.tabs.get(id).incognito, false);
    await run('tab_close');
  } finally {
    fake.focus(main.id);
  }
});

test("another agent's tabs stay with that agent", async () => {
  const opened = await run('tab_open', { url: 'https://example.net/' }, OTHER);
  const id = Number(/Opened tab (\d+)/.exec(opened.text)[1]);
  await assert.rejects(run('read_page', { tabId: id }), /belongs to another agent session \(Claude Code\)/);
  assert.doesNotMatch((await run('tabs_list')).text, new RegExp(`\\[${id}\\]`));
  assert.match((await run('tabs_list', {}, OTHER)).text, new RegExp(`\\* \\[${id}\\]`));
  await run('tab_close', { tabId: id }, OTHER);
});

test("tab_close never closes the user's tab by accident", async () => {
  await run('read_page', { tabId: docs.id });
  const r = await run('tab_close');
  assert.equal(r.isError, true);
  assert.match(r.text, /user's own tab, so it was left open/);
  assert.ok(fake.tabs.has(docs.id), 'still open');
  assert.equal(state.sessions[AGENT.id].currentTabId, null, 'released');
  const noForce = await run('tab_close', { tabId: docs.id });
  assert.ok(fake.tabs.has(docs.id) && noForce.isError);
  await run('tab_select', { tabId: docs.id, focus: false });
  const forceWithoutId = await run('tab_close', { force: true });
  assert.ok(forceWithoutId.isError && fake.tabs.has(docs.id), 'force needs an explicit tabId');
  // Explicit, intentional close of a specific user tab.
  const extra = fake.addTab(main.id, { url: 'https://close-me.example/' });
  const closed = await run('tab_close', { tabId: extra.id, force: true });
  assert.match(closed.text, /Closed the user's tab/);
  assert.equal(fake.tabs.has(extra.id), false);
});

test('agent tabs open in the agent group and close normally', async () => {
  const opened = await run('tab_open', { url: 'https://example.com/' });
  const id = Number(/Opened tab (\d+)/.exec(opened.text)[1]);
  assert.equal(state.ownerOf(id).id, AGENT.id);
  assert.match((await run('tabs_list')).text, new RegExp(`\\* \\[${id}\\] Page example\\.com/ — https://example\\.com/ \\(`));
  const closed = await run('tab_close');
  assert.match(closed.text, new RegExp(`Closed tab ${id}`));
  assert.equal(fake.tabs.has(id), false);
});

test('restricted tab access keeps agents to their own and shared tabs', async () => {
  await reset({ tabScope: 'agent' });
  const list = await run('tabs_list');
  assert.match(list.text, /only tabs you open and tabs the user shares/);
  assert.doesNotMatch(list.text, new RegExp(`\\[${mail.id}\\]`));
  await assert.rejects(run('read_page'), /No current tab\. Use tab_open/);
  await assert.rejects(run('read_page', { tabId: mail.id }), /limited agents to tabs they open and tabs the user shares/);
  await assert.rejects(run('navigate', { url: 'https://x.example/', tabId: docs.id }), /limited agents/);
  state.share(docs.id, true);
  try {
    const r = await run('read_page', { tabId: docs.id });
    assert.match(r.text, /Outline of https:\/\/docs/);
    const release = await run('tab_close', { tabId: docs.id });
    assert.match(release.text, /Stopped using shared tab/);
    assert.ok(fake.tabs.has(docs.id));
  } finally {
    state.share(docs.id, false);
  }
});

test('ask mode still asks before a new site, even in a tab the user opened', async () => {
  await reset({ siteMode: 'ask' });
  const list = await run('tabs_list');
  assert.match(list.text, /new sites need the user's approval/);
  assert.match(list.text, new RegExp(`\\[${mail.id}\\] mail\\.example\\.org — needs the user's approval before use`));
  assert.doesNotMatch(list.text, /Inbox/, 'titles of unapproved sites stay hidden');
  const selected = await run('tab_select', { tabId: mail.id, focus: false });
  assert.doesNotMatch(selected.text, /Inbox|\/inbox/);
  const path = new URL(mail.url).pathname.split('/').filter(Boolean)[0];
  if (path) assert.match((await run('tabs_list', { query: path })).text, /No tabs match/, 'query does not probe hidden paths');
  assert.match((await run('tabs_list', { query: 'mail.example' })).text, new RegExp(`\\[${mail.id}\\]`));
  const pending = run('read_page', { tabId: mail.id });
  await settle();
  assert.equal(fake.log.windowsCreated.length, 1, 'a site-access window opened');
  const [request] = sites.pendingList();
  assert.equal(request.display, 'mail.example.org');
  assert.equal(fake.agentCommands(mail.id).length, 0, 'nothing read before approval');
  await sites.answer(request.id, 'session');
  const r = await pending;
  assert.match(r.text, /Outline of https:\/\/mail/);
  state.revokeGrant('https://mail.example.org');
});

test('the indicator follows the tab in use, goes idle, then clears on pause', async () => {
  await run('read_page', { tabId: docs.id });
  await settle();
  const idle = fake.agentCommands(docs.id).filter((c) => c.cmd === 'indicator').at(-1);
  assert.equal(idle.args.state, 'idle');
  assert.equal(idle.args.client, 'Codex');
  assert.equal(idle.args.action, IDLE_TEXT);
  assert.deepEqual(activity.forSession(AGENT.id), { tabId: docs.id, text: IDLE_TEXT, busy: false });
  assert.equal(fake.log.badges.get(docs.id), 'AI');
  // Moving to another tab clears the first one.
  await run('read_page', { tabId: shop.id });
  await settle();
  assert.equal(fake.agentCommands(docs.id).filter((c) => c.cmd === 'indicator').at(-1).args.state, 'hidden');
  assert.equal(fake.log.badges.get(docs.id), '');
  assert.equal(activity.forSession(AGENT.id).tabId, shop.id);
  // Pausing hides it everywhere and blocks later idle updates.
  paused = true;
  activity.hideAll();
  await settle();
  assert.equal(fake.agentCommands(shop.id).filter((c) => c.cmd === 'indicator').at(-1).args.state, 'hidden');
  assert.equal(activity.forSession(AGENT.id), null);
});

test('screenshot-only and navigation work show the indicator', async () => {
  await run('tab_select', { tabId: docs.id, focus: false });
  const nav = await run('navigate', { url: 'https://docs.example.com/next' });
  assert.match(nav.text, /Loaded https:\/\/docs\.example\.com\/next/);
  await settle();
  const updates = fake.agentCommands(docs.id).filter((c) => c.cmd === 'indicator');
  assert.ok(updates.some((u) => u.args.state === 'busy' && u.args.action === 'Loading docs.example.com'), 'busy while leaving');
  assert.equal(updates.at(-1).args.state, 'idle', 'idle on the new page');
});

test('the indicator is never injected into pages the agent may not use', async () => {
  await reset({ siteMode: 'ask' });
  const before = fake.log.scripts.length;
  const fresh = fake.addTab(second.id, { url: 'https://unapproved.example/' });
  await run('tab_select', { tabId: fresh.id, focus: false });
  await settle();
  assert.equal(fake.log.scripts.slice(before).filter((s) => s.tabId === fresh.id).length, 0);
  assert.equal(fake.agentCommands(fresh.id).length, 0);
});

test('settings from 0.1 are kept and flagged; unsaved installs get the new defaults', async () => {
  const { local } = fake;
  local.settings = { label: '', port: 18727, tabPlacement: 'current', siteMode: 'ask', allowedSites: ['a.example'], blockedSites: ['bank.example'] };
  delete local.notice;
  const kept = await getSettings();
  assert.equal(kept.siteMode, 'ask');
  assert.equal(kept.tabScope, 'agent');
  assert.deepEqual(kept.blockedSites, ['bank.example']);
  assert.equal(kept.settingsVersion, 2);
  assert.equal(await getNotice(), 'upgrade-kept');
  assert.equal(local.settings.tabScope, 'agent', 'persisted');
  local.settings = { siteMode: 'all', port: 18727 };
  delete local.notice;
  const all = await getSettings();
  assert.equal(all.siteMode, 'all');
  assert.equal(all.tabScope, 'agent', 'tab access is not widened on upgrade');
  local.settings = { port: 19000 };
  const portOnly = await getSettings();
  assert.equal(portOnly.siteMode, 'all');
  assert.equal(portOnly.tabScope, 'all');
  assert.equal(portOnly.port, 19000);
  delete local.settings;
});

test('updateSettings validates access values', async () => {
  const s = await updateSettings({ siteMode: 'nonsense', tabScope: 'everything' });
  assert.equal(s.siteMode, 'all');
  assert.equal(s.tabScope, 'all');
  const r = await updateSettings({ siteMode: 'ask', tabScope: 'agent' });
  assert.equal(r.siteMode, 'ask');
  assert.equal(r.tabScope, 'agent');
});

test('discarded tabs are loaded again before reading', async () => {
  const sleeping = fake.addTab(second.id, { url: 'https://sleepy.example/', discarded: true });
  const r = await run('read_page', { tabId: sleeping.id });
  assert.match(r.text, /Outline of https:\/\/sleepy\.example/);
});
