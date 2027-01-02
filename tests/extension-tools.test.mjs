// Background tools added in 0.3: extract_table, page-specific refs, waits after actions,
// session end and tab listing details, against a fake browser.
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { createFakeBrowser } from './fake-browser.mjs';

const fake = createFakeBrowser();
globalThis.browser = fake.api;

const { AgentState } = await import('../extension/src/bg/state.js');
const { SiteAccess } = await import('../extension/src/bg/sites.js');
const { Activity } = await import('../extension/src/bg/activity.js');
const { createTools, EXTRACT_BUDGET_MS } = await import('../extension/src/bg/tools.js');
const { hideIndicator, showIndicator } = await import('../extension/src/bg/page.js');
const { updateSettings } = await import('../extension/src/bg/store.js');
const { titleLooksUnready } = await import('../extension/src/bg/tabs.js');
const { shortSessionId } = await import('../extension/src/lib/policy.js');

const AGENT = { id: 'session-a', label: 'Codex' };
const TWIN = { id: 'session-c', label: 'Codex' };
const OTHER = { id: 'session-b', label: 'Claude Code' };

let paused = false;
const state = new AgentState();
await state.load();
const sites = new SiteAccess(state);
const activity = new Activity({ state, sites, show: showIndicator, hide: hideIndicator, isPaused: () => paused });
const tools = createTools({ state, sites, activity, isPaused: () => paused });
const run = (name, args = {}, session = AGENT) => tools.run(session, name, args);

const main = fake.addWindow();
const report = fake.addTab(main.id, { url: 'https://reports.example.com/sales', title: 'Sales', active: true });
const other = fake.addTab(main.id, { url: 'https://docs.example.com/', title: 'Docs' });
fake.addTab(main.id, { url: 'chrome://settings/' });
const popup = fake.addWindow({ type: 'popup', focused: false });
fake.addTab(popup.id, { url: 'https://popup.example/', active: true });
const privateWin = fake.addWindow({ incognito: true, focused: false });
fake.addTab(privateWin.id, { url: 'https://private.example/', active: true });
fake.focus(main.id);
after(() => activity.hideAll());

beforeEach(async () => {
  paused = false;
  fake.hooks.agent = null;
  fake.hooks.loaded = null;
  await updateSettings({ siteMode: 'all', tabScope: 'all', allowedSites: [], blockedSites: [] });
  for (const s of Object.values(state.sessions)) s.currentTabId = null;
  fake.log.agent.length = 0;
});

test('dialog_input preserves access and only forwards valid plans to the intended action', async (t) => {
  const scripted = fake.api.scripting.executeScript;
  const setup = [];
  t.mock.method(fake.api.scripting, 'executeScript', async (o) => {
    if (o.world !== 'MAIN') return scripted(o);
    setup.push(o);
    return [{ result: true }];
  });
  const plan = [{ type: 'prompt', action: 'accept', text: 'private reply', message: 'Try this?' }];
  const call = (tool, tabId = report.id, dialogs = plan) => run('dialog_input', {
    tool, args: { tabId, dialogs, ref: 'ab12.e1', keys: 'Enter', text: 'field', fields: [] },
  });
  await assert.rejects(call('tab_close'), /input action/);
  await assert.rejects(call('click', report.id, [{ ...plan[0], action: 'cancel' }]), /Invalid dialog/);
  await updateSettings({ blockedSites: ['reports.example.com'] });
  await assert.rejects(call('click'), /blocked/);
  await updateSettings({ blockedSites: [], tabScope: 'agent' });
  await assert.rejects(call('click'), /share/);
  assert.equal(setup.length, 0);
  await updateSettings({ tabScope: 'all' });
  fake.hooks.agent = (cmd) => cmd === 'indicator' ? undefined : { text: 'OK' };
  for (const [tool, command] of Object.entries({ click: 'click', hover: 'hover', type_text: 'type', fill_form: 'fill', press_key: 'keys' })) {
    const r = await call(tool);
    assert.match(r.text, /^OK/);
    const sent = fake.log.agent.find((e) => e.cmd === command);
    assert.deepEqual(sent.args.dialogs, plan);
    assert.doesNotMatch(JSON.stringify(sent.args.indicator), /private reply|Try this/);
  }
  assert.equal(setup.length, 5);
  assert.doesNotMatch(JSON.stringify(setup), /private reply|Try this/);
});

test('a navigation that loses the page response never claims the dialog was answered or runs waitFor', async (t) => {
  const scripted = fake.api.scripting.executeScript;
  t.mock.method(fake.api.scripting, 'executeScript', async (o) => {
    if (o.world === 'MAIN') return [{ result: true }];
    if (o.args?.[0] === 'click') throw new Error('Frame with ID 0 was removed');
    return scripted(o);
  });
  const r = await run('dialog_input', { tool: 'click', args: {
    tabId: report.id, ref: 'ab12.e1', dialogs: [{ type: 'confirm', action: 'accept' }], waitFor: { text: 'Saved' },
  } });
  assert.equal(r.isError, true);
  assert.match(r.text, /Navigation interrupted dialog reporting/);
  assert.equal(fake.log.agent.some((e) => e.cmd === 'wait'), false);
});

test('a plain delay or a delay before a condition stops on pause', async () => {
  const delay = run('wait_for', { seconds: 1 });
  const beforeRead = run('wait_for', { seconds: 1, text: 'Ready', tabId: report.id });
  paused = true;
  await Promise.all([delay, beforeRead].map((pending) => assert.rejects(pending, /paused/)));
  assert.ok(!fake.log.agent.some((entry) => entry.cmd === 'wait'));
});

test('a refused tab close reports the error and preserves the session tab', async (t) => {
  const opened = await run('tab_open', {});
  const id = Number(/Opened empty tab (\d+)/.exec(opened.text)[1]);
  const remove = t.mock.method(fake.api.tabs, 'remove', async () => { throw new Error('Browser is busy'); });
  await assert.rejects(run('tab_close'), /Could not close tab .*Browser is busy/);
  assert.equal(state.ownerOf(id)?.id, AGENT.id);
  assert.equal(state.sessions[AGENT.id].currentTabId, id);
  remove.mock.restore();
  assert.match((await run('tab_close')).text, /Closed tab/);
});

test('navigation rechecks tab access after waiting for the new site', async (t) => {
  await updateSettings({ tabScope: 'agent' });
  const src = fake.addTab(main.id, { url: 'https://shared.example/' });
  const args = { tabId: src.id, url: 'https://destination.example/' };
  state.share(src.id, true);
  const approve = t.mock.method(sites, 'ensureAllowed', async () => state.share(src.id, false));
  await assert.rejects(run('navigate', args), /access was revoked/);
  assert.equal(src.url, 'https://shared.example/');
  state.share(src.id, true);
  approve.mock.mockImplementation(async () => { src.url = 'https://elsewhere.example/'; });
  await assert.rejects(run('navigate', args), /page changed/);
  assert.equal(src.url, 'https://elsewhere.example/');
  approve.mock.mockImplementation(async () => { paused = true; });
  await assert.rejects(run('navigate', args), /paused/);
  assert.ok(!fake.log.updated.some(({ id }) => id === src.id));
  state.removeTab(src.id);
  await fake.api.tabs.remove(src.id);
});

/** A paginated table: `pages` is a list of row lists; tableNext moves to the next page. */
function tablePages(pages, { columns = ['Name', 'Visits', 'Change'], lastDisabled = true, stuckAfter = null, empty = 0 } = {}) {
  let current = 0;
  const seen = { clicks: 0 };
  fake.hooks.agent = (cmd, args) => {
    if (cmd === 'table') {
      const stuck = stuckAfter !== null && current > stuckAfter;
      const index = stuck ? stuckAfter : current;
      const signature = `sig-${index}`;
      return {
        doc: 'tb12',
        refs: ['tb12.e5'],
        table: {
          ref: 'tb12.e5',
          label: 'Table "Sales"',
          columns,
          rows: pages[index],
          empty: index === 0 ? empty : 0,
          emptyRef: empty ? 'tb12.e40' : null,
          signature,
          unchanged: Boolean(args.changedFrom && args.changedFrom === signature),
          short: false,
          lang: 'en',
        },
      };
    }
    if (cmd === 'tableNext') {
      const last = current >= pages.length - 1;
      if (args.probe) return { enabled: !last };
      if (last && lastDisabled) return { disabled: true, label: `button "${args.next}"` };
      if (last) return { missing: true };
      seen.clicks++;
      current++;
      return { clicked: true, label: `button "${args.next}"`, text: 'Clicked.' };
    }
    return undefined;
  };
  return seen;
}

const parse = (r) => JSON.parse(r.text.slice(r.text.indexOf('\n') + 1));

test('extract_table converts numbers and follows pages until the next button is disabled', async () => {
  const seen = tablePages([
    [['Alpha', '1,234', '89 -40.3%'], ['Beta', '12', '7 ↑ 3%']],
    [['Gamma', '(1,200)', '']],
    [['Delta', '0', 'n/a']],
  ]);
  const r = await run('extract_table', { tabId: report.id, pages: { next: 'Next page', max: 5 } });
  assert.equal(r.isError, undefined);
  assert.match(r.text, /^Table "Sales": 4 rows × 3 columns from 3 pages, complete\./);
  const data = parse(r);
  assert.deepEqual(data.rows[0], { Name: 'Alpha', Visits: 1234, Change: { value: 89, delta: '-40.3%' } });
  assert.deepEqual(data.rows[1].Change, { value: 7, delta: '+3%' });
  assert.deepEqual(data.rows[2], { Name: 'Gamma', Visits: -1200, Change: null }, 'empty cells are null, not 0');
  assert.equal(data.rows[3].Change, 'n/a');
  assert.equal(data.complete, true);
  assert.equal(seen.clicks, 2);
  assert.deepEqual(r.refs, ['tb12.e5']);
  assert.equal(r.tab.id, report.id);
  const tableCalls = fake.agentCommands(report.id).filter((c) => c.cmd === 'table');
  assert.equal(tableCalls[1].args.changedFrom, 'sig-0', 'later pages wait for the table to change');
});

test('extract_table stops on an unchanged page instead of repeating rows', async () => {
  tablePages([[['A', '1', '']], [['B', '2', '']], [['C', '3', '']]], { stuckAfter: 0 });
  const data = parse(await run('extract_table', { tabId: report.id, pages: { next: 'Next' }, timeout: 1 }));
  assert.deepEqual(data.rows.map((r) => r.Name), ['A']);
  assert.equal(data.complete, false);
  assert.match(data.notes[0], /did not change within 1 s after clicking "Next" on page 1/);
});

test('extract_table reports pages.max, maxRows, missing controls, empty rows and pausing', async () => {
  tablePages([[['A', '1', '']], [['B', '2', '']], [['C', '3', '']]]);
  let data = parse(await run('extract_table', { tabId: report.id, pages: { next: 'Next', max: 2 } }));
  assert.equal(data.pages, 2);
  assert.equal(data.complete, false);
  assert.match(data.notes.join(' '), /Stopped after pages.max 2; "Next" is still enabled/);

  tablePages([[['A', '1', ''], ['B', '2', ''], ['C', '3', '']]]);
  data = parse(await run('extract_table', { tabId: report.id, maxRows: 2 }));
  assert.equal(data.rows.length, 2);
  assert.match(data.notes.join(' '), /Stopped at maxRows 2/);

  tablePages([[['A', '1', '']]], { lastDisabled: false });
  data = parse(await run('extract_table', { tabId: report.id, pages: { next: 'More results' } }));
  assert.match(data.notes.join(' '), /No button or link named "More results" was found/);

  tablePages([[['A', '1', '']]], { empty: 3 });
  data = parse(await run('extract_table', { tabId: report.id }));
  assert.match(data.notes.join(' '), /3 rows on page 1 stayed empty .*first: ref tb12\.e40/);
  assert.equal(data.complete, false);

  const seen = tablePages([[['A', '1', '']], [['B', '2', '']]]);
  fake.hooks.agent = ((inner) => (cmd, args, t) => {
    const r = inner(cmd, args, t);
    if (cmd === 'table') paused = true; // the user presses Stop while the first page is read
    return r;
  })(fake.hooks.agent);
  data = parse(await run('extract_table', { tabId: report.id, pages: { next: 'Next' } }));
  assert.equal(seen.clicks, 0, 'no further clicks after a pause');
  assert.match(data.notes.join(' '), /paused/);
});

/** One table whose pages are `pages`; the signature follows the rows, like the page agent's. */
function contentPages(pages, { navigate = false, table = {} } = {}) {
  let current = 0;
  const seen = { clicks: 0 };
  fake.hooks.agent = (cmd, args, t) => {
    if (cmd === 'table') {
      const rows = pages[current];
      return {
        doc: 'tb12',
        refs: ['tb12.e5'],
        table: { ref: 'tb12.e5', label: 'Table "Sales"', columns: ['Name', 'Visits'], rows, empty: 0, signature: `sig-${JSON.stringify(rows)}`, unchanged: false, short: false, lang: 'en', ...table },
      };
    }
    if (cmd === 'tableNext') {
      if (args.probe) return { enabled: current < pages.length - 1 };
      if (current >= pages.length - 1) return { disabled: true };
      seen.clicks++;
      current++;
      if (navigate) fake.api.tabs.update(t.id, { url: `https://reports.example.com/sales?page=${current + 1}` });
      return { clicked: true, label: `button "${args.next}"` };
    }
    return undefined;
  };
  return seen;
}

test('extract_table at exactly maxRows only probes for more pages and never clicks', async () => {
  let seen = contentPages([[['A', '1'], ['B', '2']], [['C', '3']]]);
  let data = parse(await run('extract_table', { tabId: report.id, maxRows: 2, pages: { next: 'Next' } }));
  assert.deepEqual(data.rows.map((r) => r.Name), ['A', 'B']);
  assert.equal(data.complete, false);
  assert.match(data.notes.join(' '), /Stopped at maxRows 2; "Next" is still enabled/);
  assert.equal(seen.clicks, 0);
  assert.ok(fake.agentCommands(report.id).filter((c) => c.cmd === 'tableNext').every((c) => c.args.probe), 'only probes');
  assert.equal(fake.agentCommands(report.id).find((c) => c.cmd === 'table').args.limit, 3, 'reads one row past maxRows to see if there are more');

  fake.log.agent.length = 0;
  seen = contentPages([[['A', '1'], ['B', '2']]]);
  data = parse(await run('extract_table', { tabId: report.id, maxRows: 2, pages: { next: 'Next' } }));
  assert.equal(data.complete, true, 'the next button is disabled: nothing more');
  assert.equal(seen.clicks, 0);
});

test('extract_table counts escaped UTF-8 JSON keys on every row and probes at the byte limit', async () => {
  const columns = Array.from({ length: 50 }, (_, i) => `${i} ${'界"'.repeat(90)}`);
  const row = columns.map(() => '0'); // shortest possible JSON values
  const rows = Array(220).fill(row);
  const args = { tabId: report.id, pages: { next: 'Next' } };
  let seen = tablePages([rows, [row]], { columns });
  const r = await run('extract_table', args);
  const data = parse(r);
  assert.equal(data.complete, false);
  assert.match(data.notes.join(' '), /3 MB output limit/);
  assert.ok(Buffer.byteLength(r.text) > 2_900_000 && Buffer.byteLength(r.text) <= 3_000_000);
  assert.equal(data.rows.at(-1)[columns.at(-1)], 0);
  assert.equal(seen.clicks, 0);

  // A full page ends exactly at the last row that fits. Even the smallest next row cannot fit.
  fake.log.agent.length = 0;
  seen = tablePages([rows.slice(0, data.rows.length), [row]], { columns });
  const full = parse(await run('extract_table', args));
  assert.equal(full.rows.length, data.rows.length);
  assert.equal(full.complete, false);
  assert.match(full.notes.join(' '), /3 MB output limit/);
  assert.equal(seen.clicks, 0);
  assert.deepEqual(fake.agentCommands(report.id).filter((c) => c.cmd === 'tableNext').map((c) => c.args.probe), [true]);

  tablePages([rows.slice(0, data.rows.length)], { columns });
  assert.equal(parse(await run('extract_table', args)).complete, true, 'a disabled next button confirms the last page fits');

  tablePages([rows], { columns });
  const csv = await run('extract_table', { tabId: report.id, format: 'csv' });
  assert.match(csv.text, /220 rows × 50 columns from 1 page, complete/);
});

test('extract_table charges doubled quotes, formula prefixes and UTF-8 bytes in CSV', async () => {
  const value = '="界界'.repeat(500);
  const field = `"'${'=""界界'.repeat(500)}"`;
  const seen = tablePages([Array(350).fill([value, value]), [['more']]], { columns: ['=a,1', 'B'] });
  const r = await run('extract_table', { tabId: report.id, format: 'csv', pages: { next: 'Next' } });
  const [summary, note, header, ...rows] = r.text.split('\n');
  assert.match(summary, /incomplete/);
  assert.match(note, /3 MB output limit/);
  assert.equal(header, `"'=a,1",B`);
  assert.equal(rows.at(-1), `${field},${field}`);
  assert.ok(Buffer.byteLength(r.text) > 2_900_000 && Buffer.byteLength(r.text) <= 3_000_000);
  assert.equal(seen.clicks, 0);
});

test('extract_table keeps long pagination names out of notes while matching the full name', async () => {
  const next = 'Next '.repeat(20_000).trim();
  const seen = tablePages([[['A']], [['B']]], { columns: ['Item'] });
  const r = await run('extract_table', { tabId: report.id, pages: { next, max: 1 } });
  assert.equal(fake.agentCommands(report.id).find((c) => c.cmd === 'tableNext').args.next, next);
  assert.match(parse(r).notes[0], /Stopped after pages.max 1; "Next .*…" is still enabled/);
  assert.ok(Buffer.byteLength(r.text) < 1000);
  assert.equal(seen.clicks, 0);
});

test('extract_table keeps earlier keys and pads earlier rows when a later page is wider', async () => {
  const name = 'x'.repeat(199);
  tablePages([[['A', 'B', 'C']], [['D', 'E', 'F', 'G']]], { columns: [name, name, 'Column 4'] });
  const data = parse(await run('extract_table', { tabId: report.id, pages: { next: 'Next' } }));
  assert.deepEqual(data.columns, [name, `${name} (2)`, 'Column 4', 'Column 4 (2)']);
  assert.deepEqual(data.rows.map((row) => data.columns.map((col) => row[col])), [['A', 'B', 'C', null], ['D', 'E', 'F', 'G']]);
  assert.equal(data.complete, true);
  assert.equal(data.notes, undefined, 'unchanged headers should not produce a warning');
});

test('extract_table stops before padding earlier rows past the byte limit', async () => {
  const seen = tablePages([Array(1000).fill(['1']), [Array(200).fill('2')], [['3']]], { columns: ['A'] });
  const r = await run('extract_table', { tabId: report.id, maxRows: 2000, pages: { next: 'Next' } });
  const data = parse(r);
  assert.equal(data.complete, false);
  assert.match(data.notes.join(' '), /3 MB output limit/);
  assert.deepEqual(data.columns, ['A']);
  assert.equal(data.rows.length, 1000);
  assert.deepEqual(data.rows.at(-1), { A: 1 });
  assert.equal(seen.clicks, 1);
});

test('extract_table never calls a short or empty read complete', async () => {
  contentPages([[]]);
  let data = parse(await run('extract_table', { tabId: report.id, timeout: 1 }));
  assert.equal(data.complete, false);
  assert.match(data.notes.join(' '), /The table had no data rows after 1 s/);

  contentPages([[]]);
  data = parse(await run('extract_table', { tabId: report.id, waitRows: 0 }));
  assert.equal(data.complete, true, 'waitRows 0 accepts an empty table');
  assert.match(data.notes.join(' '), /The table has no data rows/);

  contentPages([[['A', '1']]], { table: { short: true } });
  data = parse(await run('extract_table', { tabId: report.id, waitRows: 5, timeout: 1 }));
  assert.equal(data.complete, false);
  assert.match(data.notes.join(' '), /Page 1 had 1 row when the timeout ended; waitRows asked for 5/);
});

test('extract_table does not add pages again when they repeat, also across page loads', async () => {
  let seen = contentPages([[['A', '1']], [['B', '2']], [['A', '1']], [['B', '2']]]);
  let data = parse(await run('extract_table', { tabId: report.id, pages: { next: 'Next', max: 10 } }));
  assert.deepEqual(data.rows.map((r) => r.Name), ['A', 'B']);
  assert.equal(data.complete, false);
  assert.match(data.notes.join(' '), /Page 3 shows the same rows as page 1 .*it was not added again/);
  assert.equal(seen.clicks, 2);

  seen = contentPages([[['A', '1']], [['B', '2']], [['A', '1']]], { navigate: true });
  data = parse(await run('extract_table', { tabId: report.id, pages: { next: 'Next', max: 10 } }));
  assert.deepEqual(data.rows.map((r) => r.Name), ['A', 'B']);
  assert.match(data.notes.join(' '), /Page 3 shows the same rows as page 1/);
  const reads = fake.agentCommands(report.id).filter((c) => c.cmd === 'table');
  assert.equal(reads.at(-1).args.changedFrom, null, 'a new document is read as it is');
});

test('extract_table stops when the table is gone and never clicks elsewhere', async () => {
  contentPages([[['A', '1']], [['B', '2']]]);
  const inner = fake.hooks.agent;
  fake.hooks.agent = (cmd, args, t) => (cmd === 'tableNext' && !args.probe ? { noTable: true } : inner(cmd, args, t));
  const data = parse(await run('extract_table', { tabId: report.id, pages: { next: 'Next' } }));
  assert.equal(data.complete, false);
  assert.match(data.notes.join(' '), /The table was gone before clicking "Next"; stopped after page 1/);
});

test('extract_table marks grids that render only some rows as partial', async () => {
  contentPages([[['A', '1'], ['B', '2']]], { table: { virtual: { advertised: 500, present: 2, gaps: 0, skippedBefore: 0 } } });
  let data = parse(await run('extract_table', { tabId: report.id }));
  assert.equal(data.complete, false);
  assert.match(data.notes.join(' '), /says it has 500 rows \(aria-rowcount\), but only 2 are in the page/);

  contentPages([[['A', '1'], ['B', '2']]], { table: { virtual: { advertised: 0, present: 2, gaps: 1, skippedBefore: 0 } } });
  data = parse(await run('extract_table', { tabId: report.id }));
  assert.equal(data.complete, false);
  assert.match(data.notes.join(' '), /Row numbers in the grid skip \(aria-rowindex\)/);
});

test('extract_table keeps duplicate and empty column names apart', async () => {
  contentPages([[['A', '1', '2', 'x']]], { table: { columns: ['Name', 'Visits', 'Visits', ''] } });
  const data = parse(await run('extract_table', { tabId: report.id }));
  assert.deepEqual(data.columns, ['Name', 'Visits', 'Visits (2)', 'Column 4']);
  assert.deepEqual(data.rows[0], { Name: 'A', Visits: 1, 'Visits (2)': 2, 'Column 4': 'x' });
});

test('extract_table checks the site and pause again before each click', async () => {
  let seen = contentPages([[['A', '1']], [['B', '2']]]);
  const inner = fake.hooks.agent;
  const tab = fake.addTab(main.id, { url: 'https://moving.example/list' });
  fake.hooks.agent = (cmd, args, t) => {
    const r = inner(cmd, args, t);
    if (cmd === 'table') {
      t.url = 'https://blocked.example/list'; // the page moved to a blocked site while it was read
      t.title = 'Private list';
    }
    return r;
  };
  await updateSettings({ blockedSites: ['blocked.example'] });
  const r = await run('extract_table', { tabId: tab.id, pages: { next: 'Next' } });
  const data = parse(r);
  assert.equal(seen.clicks, 0);
  assert.equal(data.complete, false);
  assert.match(data.notes.join(' '), /Stopped after page 1: Tab \d+ is blocked/);
  assert.doesNotMatch(r.text, /Private list|blocked\.example/);
  assert.equal(r.tab, undefined, 'no title or URL of the blocked page');
  await fake.api.tabs.remove(tab.id);
});

test('extract_table stops paging before the server stops waiting for it', async () => {
  const { timeoutFor } = await import('../server/src/tools.js');
  const { MAX_CALL_MS } = await import('../server/src/hub.js');
  const longest = timeoutFor('extract_table', { timeout: 60, pages: { next: 'Next', max: 50 } });
  assert.equal(longest, MAX_CALL_MS);
  assert.ok(EXTRACT_BUDGET_MS + 10_000 <= longest, 'the budget ends well before the server gives up');

  const seen = contentPages([[['A', '1']], [['B', '2']], [['C', '3']]]);
  const r = await tools.run(AGENT, 'extract_table', { tabId: report.id, pages: { next: 'Next' } }, { timeoutMs: 5_500 });
  const data = parse(r);
  assert.deepEqual(data.rows.map((row) => row.Name), ['A']);
  assert.equal(seen.clicks, 0);
  assert.match(data.notes.join(' '), /Stopped after page 1: the time for this call \(1 s\) ran out/);
});

test('a late redirect to a blocked site is reported without its title or URL', async () => {
  await updateSettings({ blockedSites: ['blocked.example'] });
  const tab = fake.addTab(main.id, { url: 'https://reports.example.com/start' });
  fake.hooks.loaded = (t) => {
    if (!t.url.includes('late-redirect')) return;
    t.title = t.url; // still looks unready, so the title is awaited
    setTimeout(() => {
      t.url = 'https://blocked.example/secret';
      t.title = 'Secret plans';
    }, 30);
  };
  const r = await run('navigate', { url: 'https://reports.example.com/late-redirect', tabId: tab.id });
  assert.equal(r.isError, true);
  assert.equal(r.text, 'The page then redirected to a blocked site.');
  assert.equal(r.tab, undefined);

  // The redirect happens while waitFor runs: the wait result is not shown with the new page.
  fake.hooks.loaded = null;
  fake.api.tabs.update(tab.id, { url: 'https://reports.example.com/start' });
  await new Promise((resolve) => setTimeout(resolve, 30));
  fake.hooks.agent = (cmd, args, t) => {
    if (cmd !== 'wait') return undefined;
    t.url = 'https://blocked.example/secret';
    t.title = 'Secret plans';
    return { text: 'Found "Total".', refs: [] };
  };
  const w = await run('navigate', { url: 'https://reports.example.com/later', tabId: tab.id, waitFor: { text: 'Total' } });
  assert.equal(w.isError, true);
  assert.match(w.text, /The page loaded and waitFor held\. The page then redirected to a blocked site\./);
  assert.doesNotMatch(w.text, /Secret|blocked\.example/);
  assert.equal(w.tab, undefined);
  await fake.api.tabs.remove(tab.id);
});

test('a frame removed by a navigation is a navigation, not an error page', async () => {
  fake.hooks.agent = (cmd) => {
    if (cmd === 'keys') throw new Error('Frame with ID 0 was removed.');
    if (cmd === 'text') throw new Error('Frame with ID 0 is showing error page');
    return undefined;
  };
  const r = await run('press_key', { ref: 'ab12.e1', keys: 'Enter', tabId: report.id });
  assert.match(r.text, /^The action ran and the page navigated\./);
  await assert.rejects(run('get_text', { tabId: report.id }), /shows a browser error page/);
});

test('extract_table writes CSV with the header first', async () => {
  tablePages([[['=cmd()', '1,000', '']]]);
  const r = await run('extract_table', { tabId: report.id, format: 'csv' });
  assert.equal(r.text.split('\n').slice(1).join('\n'), "Name,Visits,Change\n'=cmd(),1000,");
});

test('refs from one tab are refused in another tab with a helpful hint', async () => {
  fake.hooks.agent = (cmd, args, t) => (cmd === 'snapshot' ? { text: `Outline of ${t.url}`, doc: t.id === report.id ? 'rp34' : 'dc56', refs: [] } : undefined);
  await run('read_page', { tabId: report.id });
  await run('read_page', { tabId: other.id });
  await assert.rejects(run('click', { ref: 'rp34.e2', tabId: other.id }), new RegExp(`Ref rp34\\.e2 is from tab ${report.id}, not tab ${other.id}\\. Pass tabId ${report.id}`));
  await assert.rejects(run('fill_form', { fields: [{ ref: 'rp34.e2', value: 'x' }], tabId: other.id }), /is from tab/);
  const before = fake.agentCommands(other.id).filter((c) => c.cmd === 'click').length;
  assert.equal(before, 0, 'nothing ran on the wrong page');
  // The right tab, or an unknown tag (the page decides), still goes through.
  await run('click', { ref: 'rp34.e2', tabId: report.id });
  await run('click', { ref: 'zz99.e1', tabId: report.id });
});

test('waitFor after a click and on navigation reuses the page wait', async () => {
  fake.hooks.agent = (cmd, args) => (cmd === 'wait' ? { text: `Found ${args.minCount ?? 1} rows.`, refs: ['ab12.e9'] } : undefined);
  const r = await run('click', { ref: 'ab12.e1', tabId: report.id, waitFor: { selector: 'tr', minCount: 3, stableMs: 300 } });
  assert.match(r.text, /Clicked button "Go"\. Found 3 rows\./);
  const wait = fake.agentCommands(report.id).find((c) => c.cmd === 'wait');
  assert.equal(wait.args.selector, 'tr');
  assert.equal(wait.args.stableMs, 300);
  await assert.rejects(run('click', { ref: 'ab12.e1', tabId: report.id, waitFor: { minCount: 2 } }), /waitFor needs text, textGone or selector/);

  const nav = await run('navigate', { url: 'https://reports.example.com/sales?page=2', tabId: report.id, waitFor: { text: 'Total' } });
  assert.match(nav.text, /Loaded https:\/\/reports\.example\.com\/sales\?page=2 in tab \d+\. Title: "Page reports\.example\.com\/sales"\. Found 1 rows\./);
  assert.equal(nav.tabShown, true, 'the reply already names the tab');
  assert.deepEqual(nav.refs, ['ab12.e9']);
});

test('titles that are still a URL or a placeholder count as unready', () => {
  assert.equal(titleLooksUnready('', 'https://a.test/'), true);
  assert.equal(titleLooksUnready('a.test/path', 'https://a.test/path'), true);
  assert.equal(titleLooksUnready('Loading…', 'https://a.test/'), true);
  assert.equal(titleLooksUnready('Sales report', 'https://a.test/'), false);
});

test('tabs_list explains what it leaves out, without private windows', async () => {
  const agentTab = await run('tab_open', { url: 'https://other.example.com/' }, OTHER);
  assert.match(agentTab.text, /Opened tab \d+/);
  const r = await run('tabs_list');
  assert.match(r.text, /Not listed: 1 tab of other agent sessions \(Claude Code: 1\); 1 browser page \(new tab, settings and similar\); 1 tab in popup or app windows\./);
  assert.doesNotMatch(r.text, /private/i);
});

test('same-name sessions get a short id; ended sessions give their tabs back to the user', async () => {
  state.setActive([AGENT, TWIN, OTHER]);
  const opened = await run('tab_open', { url: 'https://twin.example.com/' }, TWIN);
  const tabId = Number(/Opened tab (\d+)/.exec(opened.text)[1]);
  assert.equal(state.displayLabel(state.sessions[TWIN.id]), `Codex · ${shortSessionId(TWIN.id)}`);
  assert.equal(state.displayLabel(state.sessions[OTHER.id]), 'Claude Code');
  await assert.rejects(run('read_page', { tabId }), new RegExp(`belongs to another agent session \\(Codex · ${shortSessionId(TWIN.id)}\\)`));

  // The session's MCP process ends: the tab stays open and becomes the user's again.
  const released = state.markClosed(TWIN.id);
  assert.deepEqual(released, [tabId]);
  assert.ok(fake.tabs.has(tabId), 'never closed');
  assert.equal(state.ownerOf(tabId), null);
  assert.equal(state.sessions[TWIN.id], undefined);
  const read = await run('read_page', { tabId });
  assert.match(read.text, /Outline of https:\/\/twin\.example\.com\//);
});

test('sessions missing from the hub list end only after a grace period', async () => {
  state.setActive([AGENT, OTHER]);
  const opened = await run('tab_open', { url: 'https://gone.example.com/' }, OTHER);
  const tabId = Number(/Opened tab (\d+)/.exec(opened.text)[1]);
  state.setActive([AGENT]);
  const live = new Set([AGENT.id]);
  assert.deepEqual(state.sweepMissing(live, 1_000, 60_000), []);
  assert.deepEqual(state.sweepMissing(live, 30_000, 60_000), [], 'still within the grace period');
  assert.deepEqual(state.sweepMissing(live, 61_000, 60_000), [OTHER.id]);
  state.markClosed(OTHER.id);
  assert.equal(state.ownerOf(tabId), null);
  // A session that comes back in time keeps its tabs.
  state.setActive([AGENT, OTHER]);
  const again = await run('tab_open', { url: 'https://back.example.com/' }, OTHER);
  const backId = Number(/Opened tab (\d+)/.exec(again.text)[1]);
  state.setActive([AGENT]);
  state.sweepMissing(live, 100_000, 60_000);
  state.setActive([AGENT, OTHER]);
  assert.deepEqual(state.sweepMissing(new Set([AGENT.id, OTHER.id]), 200_000, 60_000), []);
  assert.equal(state.ownerOf(backId)?.id, OTHER.id);
});

test('screenshot refuses to bring a background tab forward when focus is false', async () => {
  await assert.rejects(run('screenshot', { tabId: other.id, focus: false }), /not showing .*another tab is in front of it.*focus:true/);
  assert.equal(fake.log.updated.filter((u) => u.id === other.id && u.active).length, 0, 'the tab was not activated');
  await assert.rejects(run('screenshot', { tabId: report.id, ref: 'ab12.e1', clip: { x: 0, y: 0, width: 10, height: 10 } }), /Pass ref or clip, not both/);
});

test('a tab belongs to one session, even when the browser names another session tab as its opener', async () => {
  state.setActive([AGENT, OTHER]);
  const mine = await run('tab_open', { url: 'https://one.example.com/' }, AGENT);
  const tabId = Number(/Opened tab (\d+)/.exec(mine.text)[1]);
  // Opera reports the active tab as the opener of tabs that extensions create; the session that
  // opened the tab must keep it.
  state.addTab(state.sessions[OTHER.id], tabId);
  assert.equal(state.ownerOf(tabId)?.id, OTHER.id);
  assert.equal(state.sessions[AGENT.id].tabIds.includes(tabId), false, 'no shared ownership');
  assert.notEqual(state.sessions[AGENT.id].currentTabId, tabId);
});

test('upload_file checks access, pause and the tab again for every step', async () => {
  fake.hooks.agent = (cmd) => (cmd === 'uploadStart' ? { id: 'rp12.u1' } : cmd.startsWith('upload') ? { text: 'Added.' } : undefined);
  const sent = () => fake.log.agent.filter((a) => a.cmd.startsWith('upload')).map((a) => a.cmd);
  const files = [{ name: 'a.jpg', size: 1, type: 'image/jpeg', lastModified: 1 }];
  const { upload } = await run('upload_file', { step: 'start', tabId: report.id, files });
  assert.deepEqual(upload, { id: 'rp12.u1', tabId: report.id });
  const piece = { step: 'piece', ...upload, file: 0, offset: 0, data: 'YQ==' };
  await run('upload_file', piece);
  assert.match((await run('upload_file', { step: 'finish', ...upload })).text, /^Added\./);
  assert.deepEqual(sent(), ['uploadStart', 'uploadPiece', 'uploadFinish']);

  await updateSettings({ blockedSites: ['reports.example.com'] });
  await assert.rejects(run('upload_file', piece), /blocked/);
  await updateSettings({ blockedSites: [], tabScope: 'agent' });
  await assert.rejects(run('upload_file', piece), /share/);
  await updateSettings({ tabScope: 'all' });
  paused = true;
  await assert.rejects(run('upload_file', piece), /paused/);
  paused = false;
  await assert.rejects(run('upload_file', { step: 'other', ...upload }), /same version/);
  assert.equal(sent().length, 3);
});
