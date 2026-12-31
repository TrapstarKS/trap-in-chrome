import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { TOOL_DEFINITIONS, validateArgs } from '../server/src/tools.js';
import { createFakeBrowser } from './fake-browser.mjs';

const fake = createFakeBrowser();
globalThis.browser = fake.api;
const { AgentState } = await import('../extension/src/bg/state.js');
const { createTools } = await import('../extension/src/bg/tools.js');
const { updateSettings } = await import('../extension/src/bg/store.js');
const agent = { id: 'session-a', label: 'Codex' };
let state, main, list;

beforeEach(async () => {
  fake.tabs.clear();
  fake.windows.clear();
  main = fake.addWindow();
  state = new AgentState();
  const tools = createTools({ state });
  list = async (args) => (await tools.run(agent, 'tabs_list', args)).text;
  await updateSettings({ tabScope: 'all', siteMode: 'all', allowedSites: [], blockedSites: [] });
});

function tabIds(text) {
  return [...text.matchAll(/^[ *] \[(\d+)\]/gm)].map((m) => Number(m[1]));
}

test('tabs_list validates page bounds', () => {
  const schema = TOOL_DEFINITIONS.find((d) => d.name === 'tabs_list').inputSchema;
  assert.equal(validateArgs(schema, { query: 'docs', offset: 100, limit: 100 }), null);
  for (const args of [{ offset: -1 }, { offset: 1.5 }, { limit: 0 }, { limit: 1.5 }, { limit: 101 }]) {
    assert.ok(validateArgs(schema, args));
  }
});

test('tabs_list continues past 100 tabs in window order without changing the current tab', async () => {
  const second = fake.addWindow();
  const last = fake.addTab(second.id, { url: 'https://second.example/' });
  state.session(agent).currentTabId = last.id;
  const ids = Array.from({ length: 101 }, (_, i) => fake.addTab(main.id, { url: `https://first.example/${i}` }).id);
  const firstPage = await list();
  assert.deepEqual(tabIds(firstPage), ids.slice(0, 100));
  assert.match(firstPage, /Showing tabs 1–100 of 102\. Call tabs_list with offset=100/);
  const lastPage = await list({ offset: 100 });
  assert.deepEqual(tabIds(lastPage), [ids[100], last.id]);
  assert.match(lastPage, /^\* \[\d+\] .*second\.example.*window 2/m);
  assert.match(lastPage, /Showing tabs 101–102 of 102\./);
  assert.doesNotMatch(lastPage, /Call tabs_list/);
  const pastEnd = await list({ offset: 102 });
  assert.deepEqual(tabIds(pastEnd), []);
  assert.match(pastEnd, /102 matching tabs.*offset=0/);
});

test('tabs_list advances by the requested page size within filtered results', async () => {
  const ids = [];
  for (let i = 0; i < 6; i++) {
    fake.addTab(main.id, { url: `https://work.example/mail/${i}` });
    ids.push(fake.addTab(main.id, { url: `https://work.example/docs/${i}` }).id);
  }
  const args = { query: 'docs', limit: 2 };
  const middle = await list({ ...args, offset: 2 });
  assert.deepEqual(tabIds(middle), ids.slice(2, 4));
  assert.match(middle, /Showing tabs 3–4 of 6\. Call tabs_list with offset=4 and the same query/);
  const last = await list({ ...args, offset: 4 });
  assert.deepEqual(tabIds(last), ids.slice(4));
  assert.match(last, /Showing tabs 5–6 of 6\./);
  assert.doesNotMatch(last, /Call tabs_list/);
});

test('tabs_list applies scope, site policy and search before counting and paging', async () => {
  await updateSettings({ siteMode: 'ask', allowedSites: ['work.example'], blockedSites: ['secret.example'] });
  fake.addTab(fake.addWindow({ incognito: true }).id, { url: 'https://work.example/docs' });
  fake.addTab(main.id, { url: 'chrome://settings/' });
  const other = fake.addTab(main.id, { url: 'https://work.example/docs' });
  state.addTab(state.session({ id: 'other' }), other.id);
  fake.addTab(main.id, { url: 'https://secret.example/docs' });
  fake.addTab(main.id, { url: 'https://waiting.example/docs', title: 'Docs' });
  const first = fake.addTab(main.id, { url: 'https://work.example/a', title: 'Docs' });
  fake.addTab(main.id, { url: 'https://work.example/b' });
  const last = fake.addTab(main.id, { url: 'https://docs.example/hidden', title: 'Hidden' });

  const args = { query: 'DOCS', limit: 1 };
  const page = await list(args);
  assert.deepEqual(tabIds(page), [first.id]);
  assert.match(page, /2 of 5 tabs match "DOCS"/);
  assert.match(page, /Showing tab 1 of 2\. Call tabs_list with offset=1 and the same query/);
  const next = await list({ ...args, offset: 1 });
  assert.deepEqual(tabIds(next), [last.id]);
  assert.match(next, /docs\.example — needs/);
  assert.doesNotMatch(next, /hidden|secret|waiting|Call tabs_list/i);

  await updateSettings({ tabScope: 'agent' });
  state.share(first.id, true);
  assert.match(await list({ ...args, offset: 1 }), /1 matching tab\. Retry with offset=0/);
  assert.match(await list({ query: 'missing', offset: 1 }), /No tabs match "missing"/);
});
