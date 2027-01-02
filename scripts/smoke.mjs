#!/usr/bin/env node
// End-to-end smoke test: real browser + built extension + MCP server over stdio.
// Uses a throwaway browser profile and a local fixture site. Nothing touches your profile.
//
// Runs two phases: the default full access (every site and regular tab, no prompts) and the
// restricted mode (ask per site, agent and shared tabs only).
//
// Usage: node scripts/smoke.mjs [--browser chrome|opera|firefox] [--headful] [--keep] [--shots dir] [--url https://…]
//                               [--mode both|default|restricted] [--client "Smoke Test"] [--show]
// Env:   CHROME_PATH, OPERA_PATH, FIREFOX_PATH to override browser locations.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const BROWSER = opt('browser', 'chrome');
const HEADFUL = args.includes('--headful');
const KEEP = args.includes('--keep');
const SHOW = args.includes('--show'); // print sample tool replies of the dashboard checks
const SHOTS = opt('shots', null);
const EXTRA_URL = opt('url', null); // optional real-world page for a timing check
const MODE = opt('mode', 'both');
// The name the smoke client reports in MCP initialize; the browser must show exactly this.
const CLIENT = opt('client', 'Smoke Test');
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const show = (label, text) => {
  if (SHOW) console.log(`\n----- ${label}\n${String(text).slice(0, 2500)}\n-----`);
};

const BROWSER_PATHS = {
  chrome: [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ],
  opera: [process.env.OPERA_PATH, '/Applications/Opera GX.app/Contents/MacOS/Opera', '/Applications/Opera.app/Contents/MacOS/Opera'],
  firefox: [process.env.FIREFOX_PATH, '/Applications/Firefox.app/Contents/MacOS/firefox', '/usr/bin/firefox', '/usr/bin/firefox-esr', 'C:\\Program Files\\Mozilla Firefox\\firefox.exe'],
};

function findBrowser(name) {
  const found = (BROWSER_PATHS[name] ?? []).filter(Boolean).find((p) => fs.existsSync(p));
  if (!found) throw new Error(`Could not find ${name}. Set ${name.toUpperCase()}_PATH.`);
  return found;
}

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** Minimal PNG decoder (8-bit grey, RGB or RGBA, not interlaced) for pixel checks. */
function decodePng(buf) {
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  let bitDepth = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      if (data[12] !== 0) throw new Error('interlaced PNG');
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType];
  if (bitDepth !== 8 || !bpp) throw new Error(`unsupported PNG (depth ${bitDepth}, color ${colorType})`);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const out = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[y * stride + x - bpp] : 0;
      const b = y > 0 ? out[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y > 0 ? out[(y - 1) * stride + x - bpp] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[y * stride + x] = v & 0xff;
    }
  }
  return {
    width,
    height,
    pixel(x, y) {
      const i = y * stride + x * bpp;
      return bpp >= 3 ? [out[i], out[i + 1], out[i + 2]] : [out[i], out[i], out[i]];
    },
  };
}

/** True when a pixel is the indicator's warm glow rather than a light page background. */
const isGlow = ([r, g, b]) => r > 200 && r - b > 60 && r - g > 40;

// ---------------------------------------------------------------------------
// Fixture site.

const PROMPT_REPLY = 'Zoë 🦊';
const PROMPT_DEFAULT = 'Guest 739';
const PAGE = `<!doctype html><html><head><title>Trap Smoke Fixture</title>
<style>body{font:16px system-ui;margin:24px} .tall{height:1800px} label{display:block;margin:6px 0}</style></head>
<body>
<header><nav><a href="/second">Second page</a> <a href="/third" target="_blank">Open third in new tab</a></nav></header>
<main>
<h1>Smoke fixture</h1>
<p>This page exercises Trap in Chrome tools.</p>
<form id="f" action="/submit" method="get">
  <label>Name <input name="name" id="name" placeholder="Your name"></label>
  <label>Email <input type="email" name="email" id="email"></label>
  <label>Password <input type="password" name="pw" id="pw"></label>
  <label>Color <select name="color" id="color"><option value="r">Red</option><option value="g">Green</option><option value="b">Blue</option></select></label>
  <label>Plan <select><option>Free</option><optgroup disabled label="Unavailable"><option>Legacy</option></optgroup><option>Pro</option></select></label>
  <label>Expiry <select autocomplete="cc-exp-month"><option value="01">Sample month</option></select></label>
  <label><input type="checkbox" name="agree" id="agree"> I agree</label>
  <label>Notes <textarea name="notes" id="notes"></textarea></label>
  <button type="submit">Send form</button>
</form>
<button id="later" type="button">Show message later</button>
<button id="notify" type="button">Test alert</button>
<button id="open-modal" type="button">Test modal</button>
<button id="questions" type="button">Test questions</button>
<dialog id="notice"><button autofocus>Close notice</button></dialog>
<div id="out" role="status"></div>
<div contenteditable="true" id="editor" aria-label="Rich editor"></div>
<ul><li>Alpha</li><li>Beta</li><li>Gamma</li></ul>
<div class="tall"></div>
<p id="bottom">Bottom of the page</p>
</main>
<div id="feedback" role="alert"></div>
<footer>
  <a href="./second">Another label</a> <a href="https://docs.example.org/start" aria-label="Guide">Docs</a>
  <a href="mailto:hello@example.org">Mail</a> <a href="/hidden" hidden>Hidden</a>
</footer>
<script>
const nativeAlert = window.alert, nativeConfirm = window.confirm, nativePrompt = window.prompt;
let notifications = 0;
let questionRuns = 0;
const feedback = document.getElementById('feedback');
function reportDialogs(result) {
  feedback.textContent = '';
  setTimeout(() => {
    const clean = window.alert === nativeAlert && window.confirm === nativeConfirm && window.prompt === nativePrompt;
    feedback.textContent = result + (clean ? ' restored' : ' leaked');
  }, 0);
}
// Never open a native dialog if the browser could not install the helper.
document.getElementById('notify').addEventListener('click', () => {
  const handled = window.alert !== nativeAlert;
  if (handled) alert('Saved #' + (++notifications));
  reportDialogs((handled ? 'Reported ' : 'Manual ') + notifications);
});
document.getElementById('questions').addEventListener('click', () => {
  let decision = 'manual';
  if (window.confirm !== nativeConfirm) {
    const approved = confirm('Publish draft?');
    decision = approved === true ? 'yes' : approved === false ? 'no' : 'invalid';
  }
  if (window.alert !== nativeAlert) alert('Draft checked');
  let reply = 'manual';
  if (window.prompt !== nativePrompt) {
    const fallback = ${JSON.stringify(PROMPT_DEFAULT)};
    const answer = decision === 'yes' ? prompt('Author?', fallback) : prompt('Author?');
    const kinds = new Map([[null, 'cancel'], ['', 'empty'], [fallback, 'default'], [${JSON.stringify(PROMPT_REPLY)}, 'custom']]);
    reply = kinds.get(answer) ?? 'invalid';
  }
  reportDialogs('Questions ' + (++questionRuns) + ' ' + decision + ' ' + reply);
});
const notice = document.getElementById('notice');
document.getElementById('open-modal').addEventListener('click', () => {
  notice.addEventListener('cancel', (event) => { event.preventDefault(); }, { once: true });
  notice.showModal();
});
document.getElementById('later').addEventListener('click', () => {
  document.getElementById('out').textContent = 'Working…';
  setTimeout(() => { document.getElementById('out').textContent = 'Delayed hello'; }, 600);
});
document.getElementById('name').addEventListener('input', (e) => { document.title = 'Typing ' + e.target.value.length; });
</script>
</body></html>`;

// A page the "user" already has open before pairing. Plain local HTML, no external assets.
const NOTES = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Weekly notes</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 15px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; color: #1d1f24; background: #f4f5f7; }
  header { display: flex; align-items: center; gap: 12px; padding: 14px 32px; background: #fff; border-bottom: 1px solid #e3e5ea; }
  header .logo { width: 28px; height: 28px; border-radius: 8px; background: #2f6fed; }
  header b { font-size: 16px; }
  header nav { margin-left: auto; display: flex; gap: 18px; color: #5d6370; font-size: 14px; }
  main { max-width: 880px; margin: 28px auto; padding: 0 24px; display: grid; grid-template-columns: 1.4fr 1fr; gap: 20px; }
  .card { background: #fff; border: 1px solid #e3e5ea; border-radius: 12px; padding: 20px 22px; }
  h1 { font-size: 22px; margin: 0 0 6px; } h2 { font-size: 15px; margin: 0 0 12px; }
  .muted { color: #5d6370; } ul { padding-left: 18px; margin: 10px 0 0; } li { margin: 4px 0; }
  label { display: block; font-size: 13px; font-weight: 600; margin: 10px 0 4px; }
  input, textarea { width: 100%; font: inherit; padding: 8px 10px; border: 1px solid #cfd3db; border-radius: 8px; background: #fff; }
  textarea { min-height: 84px; resize: vertical; }
  button { margin-top: 12px; font: 600 14px system-ui, sans-serif; padding: 9px 16px; border-radius: 8px; border: 0; background: #2f6fed; color: #fff; }
  #status { margin-top: 10px; font-size: 13px; color: #1c7a4d; min-height: 20px; }
  .tall { height: 900px; }
</style></head><body>
<header><span class="logo"></span><b>Team notes</b><nav><span>Notes</span><span>Calendar</span><span>People</span></nav></header>
<main>
  <section class="card">
    <h1>Weekly planning</h1>
    <p class="muted">Monday, 14 December</p>
    <p>Goals for the week, collected from the team standup.</p>
    <ul><li>Ship the onboarding checklist</li><li>Review open support questions</li><li>Draft the release notes</li></ul>
  </section>
  <section class="card">
    <h2>Add a note</h2>
    <form id="note" onsubmit="return false">
      <label for="title">Title</label><input id="title" name="title" placeholder="Short title">
      <label for="body">Note</label><textarea id="body" name="body" placeholder="What should the team know?"></textarea>
      <button id="save" type="submit">Save note</button>
      <div id="status" role="status"></div>
    </form>
  </section>
</main>
<div class="tall"></div>
<script>
document.getElementById('save').addEventListener('click', () => {
  const status = document.getElementById('status');
  status.textContent = 'Saving…';
  setTimeout(() => { status.textContent = 'Note saved: ' + document.getElementById('title').value; }, Number(new URLSearchParams(location.search).get('delay') || 700));
});
</script>
</body></html>`;

// A dashboard with the patterns 0.3 handles: delayed rendering, the same text in two cards, a
// large sidebar, lazy table rows, an ARIA grid with trend icons and badges, client-side
// pagination and controls that change when clicked. All data is fictional.
const GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const APP = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Loading</title>
<script>document.title = location.host + location.pathname;</script>
<style>
  body { margin: 0; font: 14px system-ui, sans-serif; display: flex; }
  nav.side { width: 180px; padding: 12px; } nav.side a { display: block; margin: 2px 0; }
  main { flex: 1; padding: 12px 20px; }
  .card { border: 1px solid #ccc; border-radius: 8px; padding: 6px 12px; margin: 8px 0; }
  table, [role=grid] { border-collapse: collapse; margin: 8px 0; }
  td, th { border: 1px solid #ddd; padding: 2px 8px; }
  [role=row] { display: flex; gap: 16px; } [role=columnheader] { font-weight: 600; }
  .badge { background: #fde; border-radius: 8px; padding: 0 5px; margin-left: 4px; }
  .spacer { height: 1200px; }
</style></head><body>
<nav class="side" aria-label="Sidebar">${Array.from({ length: 14 }, (_, i) => `<a href="#report-${i + 1}">Report ${i + 1}</a>`).join('')}</nav>
<main>
  <h1>Dashboard</h1>
  <div role="toolbar" aria-label="Filters">
    <button id="apply" type="button">Apply</button> <button type="button">Reset</button> <button type="button">Export</button>
    <button id="icon-only" type="button" style="width:30px;height:26px"><svg width="14" height="14" aria-hidden="true"><circle cx="7" cy="7" r="5"/></svg></button>
    <span id="filter-status" role="status"></span>
  </div>
  <div role="menu" aria-label="View"><div role="menuitemcheckbox" aria-checked="false" tabindex="0" id="totals">Show totals</div></div>
  <p><button id="once" type="button">Submit once</button> <button id="dismiss" type="button">Dismiss notice</button></p>
  <section class="card" id="card-a"><h2>Card A</h2><p class="state">Idle</p><button id="refresh-a" type="button">Refresh A</button></section>
  <section class="card" id="card-b"><h2>Card B</h2><p class="state">Ready</p></section>
  <ul id="results"></ul>
  <div class="spacer"></div>
  <h2>Sales</h2>
  <table id="sales"><thead><tr><th>Name</th><th>Visits</th><th>Change</th></tr></thead><tbody></tbody></table>
  <h2>Trends</h2>
  <div role="grid" id="trends" aria-label="Trends">
    <div role="row"><span role="columnheader">Metric</span><span role="columnheader">Value</span></div>
    <div role="row"><span role="gridcell">Signups</span><span role="gridcell">1,204 <i class="material-icons" aria-hidden="true">arrow_upward</i><span class="badge">12%</span></span></div>
    <div role="row"><span role="gridcell">Churn</span><span role="gridcell">89 <svg width="10" height="10" aria-label="Decrease"><path d="M0 0L10 0L5 10Z"/></svg><span class="badge">40.3%</span><span style="display:none">hidden note</span></span></div>
  </div>
  <h2>Orders</h2>
  <table id="orders"><thead><tr><th>Order</th><th>Total</th></tr></thead><tbody></tbody></table>
  <button id="prev-page" type="button" disabled>Previous page</button> <button id="next-page" type="button">Next page</button>
</main>
<script>
const $ = (id) => document.getElementById(id);
setTimeout(() => { document.title = 'Dashboard — Sales'; }, 400);
['North', 'South', 'East', 'West', 'Central'].forEach((n, i) => setTimeout(() => {
  const li = document.createElement('li'); li.textContent = n + ' region'; $('results').append(li);
}, 150 * (i + 1)));
$('refresh-a').addEventListener('click', () => {
  const s = document.querySelector('#card-a .state');
  s.textContent = 'Loading…';
  setTimeout(() => { s.textContent = 'Ready'; }, 500);
});
$('apply').addEventListener('click', () => { $('filter-status').textContent = 'Filters applied'; });
$('totals').addEventListener('click', () => $('totals').setAttribute('aria-checked', String($('totals').getAttribute('aria-checked') !== 'true')));
$('once').addEventListener('click', () => { $('once').disabled = true; });
$('dismiss').addEventListener('click', () => $('dismiss').remove());
// Sales: 30 rows; rows after the eighth fill in only when scrolled into view.
const fill = (tr) => {
  const i = Number(tr.dataset.i);
  const arrow = i % 2 ? '<svg width="10" height="10" aria-label="Increase"><path d="M5 0L10 10L0 10Z"/></svg>' : '<svg width="10" height="10" aria-label="Decrease"><path d="M0 0L10 0L5 10Z"/></svg>';
  tr.innerHTML = '<td><img alt="Store ' + i + '" src="${GIF}" width="8" height="8"> Store ' + i + '</td><td>' + (1000 + i * 37).toLocaleString('en-US') + '</td><td>' + i * 3 + ' ' + arrow + '<span class="badge">' + (i * 1.5).toFixed(1) + '%</span></td>';
};
const lazy = new IntersectionObserver((entries) => entries.forEach((e) => {
  if (e.isIntersecting && !e.target.children[0].textContent) setTimeout(() => fill(e.target), 100);
}));
for (let i = 1; i <= 30; i++) {
  const tr = document.createElement('tr'); tr.dataset.i = i; tr.innerHTML = '<td></td><td></td><td></td>';
  $('sales').tBodies[0].append(tr);
  if (i <= 8) fill(tr); else lazy.observe(tr);
}
// Orders: three pages of four rows, rendered after a delay, like a slow API.
let page = 1;
const render = () => {
  const body = $('orders').tBodies[0];
  body.innerHTML = '';
  $('next-page').disabled = true; $('prev-page').disabled = true;
  setTimeout(() => {
    for (let k = 1; k <= 4; k++) {
      const n = (page - 1) * 4 + k;
      const tr = document.createElement('tr');
      tr.innerHTML = '<td>Order #' + (1000 + n) + '</td><td>' + (1240 + n * 10).toLocaleString('en-US', { minimumFractionDigits: 2 }) + '</td>';
      body.append(tr);
    }
    $('next-page').disabled = page >= 3; $('prev-page').disabled = page <= 1;
  }, 300);
};
$('next-page').addEventListener('click', () => { page++; render(); });
$('prev-page').addEventListener('click', () => { page--; render(); });
setTimeout(render, 300);
</script>
</body></html>`;

// A KPI board in the style of common dashboard kits: the change badge comes before the value,
// its arrow is an unnamed SVG with only a data-testid, and the value follows with no space. A
// clock next to the table ticks all the time; a grid advertises more rows than it renders.
const KPI = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>KPI board</title>
<style>body { margin: 12px; font: 14px system-ui, sans-serif; } td, th { border: 1px solid #ddd; padding: 2px 8px; }
.chip { display: inline-flex; align-items: center; background: #eef; border-radius: 8px; padding: 0 4px; margin-right: 4px; }
[role=row] { display: flex; gap: 12px; } #panel { height: 80px; width: 320px; overflow: auto; border: 1px solid #ccc; } #panel .tall { height: 400px; }</style></head>
<body><h1>KPI board</h1>
<div id="board"><p>Updated <span id="clock">0</span> s ago</p>
<table id="kpi"><thead><tr><th>Store</th><th>Visits</th></tr></thead><tbody>
<tr><td><img alt="Store Alpha" src="${GIF}" width="8" height="8">Store Alpha</td><td><span class="chip"><svg data-testid="ArrowDownwardIcon" aria-hidden="true" focusable="false" width="10" height="10"><path d="M0 0L10 0L5 10Z"/></svg>40.3%</span>89</td></tr>
<tr><td><img alt="Store Beta" src="${GIF}" width="8" height="8">Store Beta</td><td><span class="chip"><svg data-testid="ArrowUpwardIcon" aria-hidden="true" focusable="false" width="10" height="10"><path d="M5 0L10 10L0 10Z"/></svg>&gt;1,000.0%</span>12,345</td></tr>
<tr><td><img alt="Store Gamma" src="${GIF}" width="8" height="8">Store Gamma</td><td><span class="chip"><svg aria-hidden="true" width="10" height="10"><circle cx="5" cy="5" r="4"/></svg>7.5%</span>310</td></tr>
</tbody></table></div>
<div role="grid" id="feed" aria-label="Feed" aria-rowcount="250">
<div role="row" aria-rowindex="1"><span role="columnheader">Item</span><span role="columnheader">Score</span></div>
<div role="row" aria-rowindex="2"><span role="gridcell">Item 1</span><span role="gridcell">5</span></div>
<div role="row" aria-rowindex="3"><span role="gridcell">Item 2</span><span role="gridcell">8</span></div></div>
<div id="panel"><div class="tall"></div><p id="deep">Deep in the panel</p></div>
<script>let n = 0; setInterval(() => { document.getElementById('clock').textContent = String(++n); }, 80);</script>
</body></html>`;

// An app layout where the window does not scroll; a panel does.
const PANEL = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Panel app</title>
<style>html, body { height: 100%; margin: 0; overflow: hidden; font: 14px system-ui, sans-serif; } .app { display: flex; height: 100%; }
.rail { width: 140px; padding: 8px; } .scroller { flex: 1; overflow: auto; padding: 0 16px; } .content { height: 4000px; }</style></head>
<body><div class="app"><nav class="rail" aria-label="Rail"><a href="#a">Inbox</a></nav>
<main class="scroller"><h1>Panel</h1><div class="content"></div><p>End of panel</p></main></div></body></html>`;

// A hidden file input behind a button, like most upload pages, and two more in a form.
const UPLOAD = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Upload</title></head><body><main><h1>Upload</h1>
<div id="drop"><p>Drop a video here</p><button type="button">Select video</button><input id="video" type="file" accept="video/*" style="display:none"></div>
<form><label>Photos <input id="photos" type="file" multiple></label><label>Contract <input id="contract" type="file" disabled></label></form>
<p id="out" role="status"></p></main>
<script>document.addEventListener('change', async (e) => {
  const lines = [];
  for (const f of e.target.files) {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', await f.arrayBuffer()));
    lines.push([e.target.id, f.name, f.type, f.size, [...hash.slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('')].join(' '));
  }
  document.getElementById('out').textContent = 'Received: ' + lines.join('; ');
});</script></body></html>`;

function startFixture({ other } = {}) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://x');
      const html = (body, status = 200, headers = {}) => {
        res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', ...headers });
        res.end(body);
      };
      if (url.pathname === '/') return html(PAGE);
      if (url.pathname === '/notes') return html(NOTES);
      if (url.pathname === '/app') return html(APP);
      if (url.pathname === '/panel') return html(PANEL);
      if (url.pathname === '/kpi') return html(KPI);
      if (url.pathname === '/upload') return html(UPLOAD);
      if (url.pathname === '/csp') {
        // A strict policy: no inline styles or scripts from the page or anyone else.
        return html('<!doctype html><title>Strict CSP</title><h1>Strict CSP page</h1><p>Inline styles are not allowed here.</p>', 200, {
          'Content-Security-Policy': "default-src 'none'; style-src 'none'; script-src 'none'",
        });
      }
      if (url.pathname === '/second') return html('<!doctype html><title>Second</title><h1>Second page</h1><p>Hello from the second page.</p>');
      if (url.pathname === '/third') return html('<!doctype html><title>Third</title><h1>Third page</h1>');
      if (url.pathname === '/submit') {
        const items = [...url.searchParams].map(([k, v]) => `<li>${k}=${v.replace(/</g, '&lt;')}</li>`).join('');
        return html(`<!doctype html><title>Submitted</title><h1>Submitted</h1><ul>${items}</ul>`);
      }
      if (url.pathname === '/redirect') {
        // To another origin: the second fixture server when there is one.
        res.writeHead(302, { Location: other ? `${other()}/second` : `http://localhost:${server.address().port}/second` });
        return res.end();
      }
      html('not found', 404);
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

// ---------------------------------------------------------------------------
// MCP client over stdio.

function startMcp(env) {
  const child = spawn(process.execPath, [path.join(root, 'server', 'bin', 'trap-in-chrome-mcp.js')], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map();
  let seq = 0;
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  });
  return {
    child,
    get stderr() {
      return stderr;
    },
    request(method, params) {
      const id = ++seq;
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      return new Promise((resolve) => pending.set(id, resolve));
    },
    async call(name, a = {}) {
      const msg = await this.request('tools/call', { name, arguments: a });
      if (msg.error) throw new Error(`${name}: ${msg.error.message}`);
      const r = msg.result;
      return { ...r, text: r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n'), image: r.content.find((c) => c.type === 'image') };
    },
    stop() {
      child.stdin.end();
      return new Promise((r) => child.once('exit', r));
    },
  };
}

// ---------------------------------------------------------------------------
// Chromium driver over the DevTools pipe (works with branded Chrome 137+).

class CdpDriver {
  constructor(exe, profile) {
    this.exe = exe;
    this.profile = profile;
    this.seq = 0;
    this.pending = new Map();
    this.sessions = new Map();
  }

  async start() {
    const flags = [
      '--remote-debugging-pipe',
      '--enable-unsafe-extension-debugging',
      `--user-data-dir=${this.profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-sync',
      '--password-store=basic',
      '--use-mock-keychain',
      '--window-size=1280,900',
    ];
    if (!HEADFUL) flags.push('--headless=new');
    flags.push('about:blank');
    this.child = spawn(this.exe, flags, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
    this.child.stderr.on('data', () => {});
    let buf = '';
    this.child.stdio[4].on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\0')) >= 0) {
        const msg = JSON.parse(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(`${msg.error.message} ${msg.error.data ?? ''}`));
          else resolve(msg.result);
        }
      }
    });
    const version = await this.send('Browser.getVersion');
    return `${version.product}`;
  }

  send(method, params = {}, sessionId) {
    const id = ++this.seq;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    this.child.stdio[3].write(JSON.stringify(msg) + '\0');
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP ${method} timed out`));
      }, 30_000).unref();
    });
  }

  async loadExtension(dir) {
    const { id } = await this.send('Extensions.loadUnpacked', { path: dir });
    this.extId = id;
    this.base = `chrome-extension://${id}/`;
    return id;
  }

  async attach(targetId) {
    if (this.sessions.has(targetId)) return this.sessions.get(targetId);
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    this.sessions.set(targetId, sessionId);
    (this.targets ??= new Map()).set(sessionId, targetId);
    return sessionId;
  }

  /** Opens a web page as the user would, in a new tab or a new window. */
  async openPage(url, { newWindow = false } = {}) {
    const { targetId } = await this.send('Target.createTarget', { url, newWindow });
    const sessionId = await this.attach(targetId);
    await this.send('Page.enable', {}, sessionId);
    for (let i = 0; i < 100; i++) {
      if ((await this.eval(sessionId, 'document.readyState').catch(() => '')) === 'complete') break;
      await sleep(100);
    }
    return sessionId;
  }

  async activate(sessionId) {
    await this.send('Target.activateTarget', { targetId: this.targets.get(sessionId) });
    await sleep(200);
  }

  async closePage(sessionId) {
    await this.send('Target.closeTarget', { targetId: this.targets.get(sessionId) }).catch(() => {});
  }

  /** A real (trusted) mouse click at CSS pixel coordinates of the viewport. */
  async click(sessionId, x, y) {
    const at = { x: Math.round(x), y: Math.round(y) };
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at }, sessionId);
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button: 'left', clickCount: 1 }, sessionId);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', clickCount: 1 }, sessionId);
  }

  /** What the page renders right now, including the indicator, as PNG bytes. */
  async capture(sessionId) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    return Buffer.from(data, 'base64');
  }

  async openExtensionPage(page) {
    const { targetId } = await this.send('Target.createTarget', { url: this.base + page });
    await sleep(800);
    return this.attach(targetId);
  }

  async findPage(substring, timeoutMs = 20_000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const { targetInfos } = await this.send('Target.getTargets');
      const t = targetInfos.find((i) => i.type === 'page' && i.url.includes(substring));
      if (t) return this.attach(t.targetId);
      await sleep(150);
    }
    throw new Error(`No page matching ${substring}`);
  }

  async screenshot(sessionId, file, { width, height, scale = 2, clip }) {
    await this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false }, sessionId);
    await sleep(400);
    const params = { format: 'png' };
    if (clip) Object.assign(params, { clip: { ...clip, scale: 1 }, captureBeyondViewport: true });
    const { data } = await this.send('Page.captureScreenshot', params, sessionId);
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
  }

  async eval(sessionId, expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }

  async close() {
    try {
      await this.send('Browser.close');
    } catch {
      /* ignore */
    }
    await Promise.race([new Promise((r) => this.child.once('exit', r)), sleep(3000)]);
    this.child.kill('SIGKILL');
  }
}

// ---------------------------------------------------------------------------
// Firefox driver over WebDriver BiDi.

class BidiDriver {
  constructor(exe, profile) {
    this.exe = exe;
    this.profile = profile;
    this.seq = 0;
    this.pending = new Map();
    this.contexts = new Map();
    this.uuid = '6f1c2a5e-6b1d-4a43-9c9e-5d0a7c3b1e21';
  }

  async start() {
    const prefs = {
      'extensions.webextensions.uuids': JSON.stringify({ 'trap-in-chrome@trapstarks.github.io': this.uuid }),
      'browser.shell.checkDefaultBrowser': false,
      'datareporting.policy.dataSubmissionEnabled': false,
      'toolkit.telemetry.reportingpolicy.firstRun': false,
      'browser.aboutwelcome.enabled': false,
      'extensions.autoDisableScopes': 0,
    };
    fs.writeFileSync(
      path.join(this.profile, 'user.js'),
      Object.entries(prefs).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('\n'),
    );
    const flags = ['--remote-debugging-port=0', '--profile', this.profile, '--no-remote', '--new-instance'];
    if (!HEADFUL) flags.push('--headless');
    // System access lets BiDi script extension pages in this throwaway profile.
    this.child = spawn(this.exe, flags, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' } });
    const wsUrl = await new Promise((resolve, reject) => {
      let out = '';
      const onData = (d) => {
        out += d;
        const m = /WebDriver BiDi listening on (ws:\/\/[^\s]+)/.exec(out);
        if (m) resolve(m[1]);
      };
      this.child.stderr.on('data', onData);
      this.child.stdout.on('data', onData);
      setTimeout(() => reject(new Error(`Firefox did not start BiDi: ${out.slice(-500)}`)), 30_000).unref();
    });
    this.ws = new WebSocket(`${wsUrl.replace(/\/$/, '')}/session`);
    await new Promise((r, j) => {
      this.ws.onopen = r;
      this.ws.onerror = j;
    });
    this.ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.type === 'error') reject(new Error(`${msg.error}: ${msg.message}`));
        else resolve(msg.result);
      }
    };
    const session = await this.send('session.new', { capabilities: { alwaysMatch: { acceptInsecureCerts: true } } });
    return `Firefox ${session.capabilities.browserVersion}`;
  }

  send(method, params = {}) {
    const id = ++this.seq;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`BiDi ${method} timed out`));
      }, 30_000).unref();
    });
  }

  async loadExtension(dir) {
    const { extension } = await this.send('webExtension.install', { extensionData: { type: 'path', path: dir } });
    this.base = `moz-extension://${this.uuid}/`;
    return extension;
  }

  async openExtensionPage(page) {
    // BiDi may not navigate to extension URLs, but the extension opens its welcome page on
    // install. Reuse that page and move it with script.
    const context = await this.findPage(this.base);
    await this.eval(context, `(location.href = ${JSON.stringify(this.base + page)}, true)`);
    await sleep(800);
    return context;
  }

  async findPage(substring, timeoutMs = 20_000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const { contexts } = await this.send('browsingContext.getTree', {});
      const flat = [];
      const walk = (list) => list.forEach((c) => (flat.push(c), walk(c.children ?? [])));
      walk(contexts);
      const found = flat.find((c) => c.url.includes(substring));
      if (found) return found.context;
      await sleep(150);
    }
    throw new Error(`No page matching ${substring}`);
  }

  async openPage(url, { newWindow = false } = {}) {
    const { context } = await this.send('browsingContext.create', { type: newWindow ? 'window' : 'tab' });
    await this.send('browsingContext.navigate', { context, url, wait: 'complete' });
    return context;
  }

  async activate(context) {
    await this.send('browsingContext.activate', { context });
    await sleep(200);
  }

  async closePage(context) {
    await this.send('browsingContext.close', { context }).catch(() => {});
  }

  async click(context, x, y) {
    await this.send('input.performActions', {
      context,
      actions: [
        {
          type: 'pointer',
          id: 'mouse',
          parameters: { pointerType: 'mouse' },
          actions: [
            { type: 'pointerMove', x: Math.round(x), y: Math.round(y) },
            { type: 'pointerDown', button: 0 },
            { type: 'pointerUp', button: 0 },
          ],
        },
      ],
    });
    await this.send('input.releaseActions', { context }).catch(() => {});
  }

  async capture(context) {
    const { data } = await this.send('browsingContext.captureScreenshot', { context });
    return Buffer.from(data, 'base64');
  }

  async screenshot(context, file, { width, height, scale = 2, clip }) {
    await this.send('browsingContext.setViewport', { context, viewport: { width, height }, devicePixelRatio: scale });
    await sleep(400);
    const params = { context };
    if (clip) Object.assign(params, { origin: 'document', clip: { type: 'box', ...clip } });
    const { data } = await this.send('browsingContext.captureScreenshot', params);
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
  }

  async eval(context, expression) {
    const wrapped = `(async () => JSON.stringify((await (${expression})) ?? null))()`;
    const r = await this.send('script.evaluate', { expression: wrapped, target: { context }, awaitPromise: true });
    if (r.type === 'exception') throw new Error(r.exceptionDetails?.text || 'evaluation failed');
    return JSON.parse(r.result?.value ?? 'null');
  }

  async close() {
    try {
      await this.send('browser.close');
    } catch {
      /* ignore */
    }
    await Promise.race([new Promise((r) => this.child.once('exit', r)), sleep(3000)]);
    this.child.kill('SIGKILL');
  }
}

// ---------------------------------------------------------------------------

const results = [];
async function check(name, fn) {
  const start = Date.now();
  try {
    const note = await fn();
    results.push({ name, ok: true, ms: Date.now() - start, note: note ?? '' });
    console.log(`  ✓ ${name} (${Date.now() - start} ms)${note ? ` — ${note}` : ''}`);
  } catch (err) {
    results.push({ name, ok: false, ms: Date.now() - start, note: err.message });
    console.log(`  ✗ ${name}: ${err.message}`);
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

/** Calls a tool that should raise a site-access prompt and answers it in the prompt window. */
let promptShot = false;
async function callWithPrompt(driver, mcp, tool, toolArgs, answer) {
  const pending = mcp.call(tool, toolArgs);
  const page = await driver.findPage('ui/prompt.html');
  await sleep(300);
  if (SHOTS && driver.screenshot && !promptShot) {
    promptShot = true;
    await driver.screenshot(page, path.join(SHOTS, 'prompt.png'), { width: 440, height: 400 });
  }
  await driver.eval(page, `document.getElementById(${JSON.stringify(answer)}).click(), true`);
  return pending;
}

async function main() {
  const exe = findBrowser(BROWSER);
  console.log(`Smoke test with ${BROWSER} (${exe}), mode ${MODE}, client "${CLIENT}"`);
  const build = spawnSync(process.execPath, [path.join(root, 'scripts', 'build.mjs')], { stdio: 'inherit' });
  if (build.status !== 0) throw build.error ?? new Error('Extension build failed.');
  const extDir = path.join(root, 'dist', BROWSER === 'firefox' ? 'firefox' : 'chromium');

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'trap-smoke-'));
  const profile = path.join(work, 'profile');
  fs.mkdirSync(profile);
  let fixture2 = null;
  const fixture = await startFixture({ other: () => `http://127.0.0.1:${fixture2.address().port}` });
  fixture2 = await startFixture();
  const port = fixture.address().port;
  const site = `http://127.0.0.1:${port}`;
  const otherSite = `http://127.0.0.1:${fixture2.address().port}`; // another origin (port)
  const localSite = `http://localhost:${port}`; // another origin, used for blocking
  const bridgePort = await freePort();
  const shotDir = path.join(work, 'screenshots');
  fs.mkdirSync(shotDir);
  const uploadDir = path.join(work, 'uploads');
  fs.mkdirSync(uploadDir);
  const video = crypto.randomBytes(7 * 1024 * 1024 + 11); // several pieces
  fs.writeFileSync(path.join(uploadDir, 'clip.mp4'), video);
  fs.writeFileSync(path.join(uploadDir, 'um.jpg'), 'one');
  fs.writeFileSync(path.join(uploadDir, 'dois.png'), 'two');
  const mcpEnv = { TRAP_IN_CHROME_UPLOAD_DIR: uploadDir, TRAP_IN_CHROME_HOME: path.join(work, 'config'), TRAP_IN_CHROME_PORT: String(bridgePort), TRAP_IN_CHROME_LOG: 'info', TRAP_IN_CHROME_SCREENSHOT_DIR: shotDir };
  const mcp = startMcp(mcpEnv);
  const driver = BROWSER === 'firefox' ? new BidiDriver(exe, profile) : new CdpDriver(exe, profile);

  let snapshot = '';
  const ref = (pattern) => {
    const line = snapshot.split('\n').find((l) => pattern.test(l));
    const m = /\[ref=([a-z0-9]{4}\.e\d+)\]/.exec(line ?? '');
    if (!m) throw new Error(`no ref for ${pattern}`);
    return m[1];
  };

  try {
    const init = await mcp.request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'trap-smoke', title: CLIENT, version: '1' },
    });
    assert(init.result?.serverInfo?.name === 'trap-in-chrome', 'MCP initialize failed');
    console.log(`  browser: ${await driver.start()}`);
    console.log(`  extension: ${await driver.loadExtension(extDir)}`);
    await sleep(1500);

    // Tabs the user already has open before pairing: one here and one in a second window.
    const userNotes = await driver.openPage(`${site}/notes?tab=notes`);
    const userOther = await driver.openPage(`${site}/notes?tab=other&delay=100`, { newWindow: true });

    const waitUntil = async (page, expression) => {
      for (let i = 0; i < 100; i++) {
        if (await driver.eval(page, expression)) return;
        await sleep(50);
      }
      throw new Error(`Timed out waiting for ${expression}`);
    };
    let popup;
    const options = await driver.openExtensionPage('ui/options.html');
    if (MODE !== 'restricted') {
      await check('settings look up a subdomain and reflect rule removal', async () => {
        await driver.eval(options, `(() => {
          const form = document.querySelector('form[data-list="blocked"]');
          form.querySelector('input').value = 'example.org';
          form.requestSubmit();
        })()`);
        await waitUntil(options, `!!document.querySelector('#blocked button')`);
        await driver.eval(options, `(() => {
          const filter = document.getElementById('site-filter');
          filter.value = 'https://shop.example.org';
          filter.dispatchEvent(new Event('input'));
        })()`);
        await waitUntil(options, `document.querySelector('#site-result').textContent.includes('is blocked') && !!document.querySelector('#blocked button')`);
        await driver.eval(options, `document.querySelector('#blocked button').click()`);
        await waitUntil(options, `!document.querySelector('#blocked button') && document.querySelector('#site-result').textContent.includes('is allowed')`);
      });
    }

    await check('pair through the extension popup', async () => {
      const status = await mcp.call('browser_status');
      const code = /code ([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(status.text)?.[1];
      assert(code, `no pairing code in: ${status.text}`);
      await driver.eval(options, `(() => {
        const port = document.getElementById('port');
        port.value = '${bridgePort}';
        port.dispatchEvent(new Event('change'));
      })()`);
      await waitUntil(options, `(globalThis.browser ?? chrome).storage.local.get('settings').then(s => s.settings?.port === ${bridgePort})`);
      popup = await driver.openExtensionPage('ui/popup.html');
      await waitUntil(popup, `!document.getElementById('pair').hidden`);
      const formatted = await driver.eval(popup, `(() => {
        const data = new DataTransfer();
        data.setData('text/plain', 'Pairing code: ${code.toLowerCase()}');
        const field = document.getElementById('code');
        // Firefox drops clipboardData passed to the ClipboardEvent constructor.
        const paste = new Event('paste', { cancelable: true });
        Object.defineProperty(paste, 'clipboardData', { value: data });
        field.dispatchEvent(paste);
        return field.value;
      })()`);
      assert(formatted === code, 'Pasted message did not populate the pairing field.');
      await driver.eval(popup, `document.getElementById('pair-form').requestSubmit()`);
      await waitUntil(popup, `!document.getElementById('conn').hidden || !!document.getElementById('pair-error').textContent`);
      const error = await driver.eval(popup, `document.getElementById('pair-error').textContent`);
      assert(!error, `pairing failed: ${error}`);
      const after = await mcp.call('browser_status');
      assert(/connected/.test(after.text), after.text);
    });

    if (!results.at(-1).ok) return; // All remaining checks need a paired browser.

    // Helpers that run in the extension page (the harness only; agents have no such access).
    const extEval = (expr) => driver.eval(popup, expr);
    const extSend = (msg) => extEval(`(globalThis.browser ?? chrome).runtime.sendMessage(${JSON.stringify(msg)})`);
    // A new browser target can exist before the extension sees its committed URL.
    const tabIdOf = async (part) => {
      for (let i = 0; i < 50; i++) {
        const id = await extEval(
          `(async () => { const tabs = await (globalThis.browser ?? chrome).tabs.query({}); return tabs.find(t => t.url?.includes(${JSON.stringify(part)}) && t.status === 'complete')?.id ?? null; })()`,
        );
        if (id != null) return id;
        await sleep(100);
      }
      throw new Error(`No loaded tab matching "${part}"`);
    };
    const indicatorOf = (tabId) =>
      extEval(
        `(async () => { const [r] = await (globalThis.browser ?? chrome).scripting.executeScript({ target: { tabId: ${tabId} }, func: () => (globalThis.__trapInChrome ? globalThis.__trapInChrome.run('indicatorState') : { injected: false }) }); return r ? r.result : null; })()`,
      );
    const noPrompt = async () => {
      let found = false;
      try {
        await driver.findPage('ui/prompt.html', 700);
        found = true;
      } catch {
        /* no prompt: expected */
      }
      if (found) throw new Error('a site-access window opened');
    };

    let notesId = null;
    let otherId = null;

    if (MODE !== 'restricted') {
      console.log('\n  Default access: every site and regular tab');

      await check('access summary says full access by default', async () => {
        const state = await extSend({ type: 'get_state' });
        const a = state?.result?.access;
        assert(a?.siteMode === 'all' && a?.tabScope === 'all', JSON.stringify(a));
      });

      await check('pre-existing tabs in every window are listed, with no prompt', async () => {
        notesId = await tabIdOf('tab=notes');
        otherId = await tabIdOf('tab=other');
        assert(notesId && otherId, 'user tabs not found');
        const r = await mcp.call('tabs_list');
        assert(/every regular tab in this browser; every website except sites the user blocked/.test(r.text), r.text);
        assert(r.text.includes(`[${notesId}] Weekly notes`) && r.text.includes(`[${otherId}] Weekly notes`), r.text);
        assert(/window 2/.test(r.text), r.text);
        const status = await mcp.call('browser_status');
        assert(status.text.includes(`[${notesId}]`), status.text);
        await noPrompt();
      });

      await check('tabs_list paginates filtered results without duplicates', async () => {
        const first = await mcp.call('tabs_list', { query: 'Weekly notes', limit: 1 });
        const last = await mcp.call('tabs_list', { query: 'Weekly notes', limit: 1, offset: 1 });
        const ids = [first, last].map((r) => Number(/\[(\d+)\] Weekly notes/.exec(r.text)?.[1]));
        assert(ids.includes(notesId) && ids.includes(otherId) && /offset=1/.test(first.text), first.text + last.text);
      });

      // Bring the user's tab and window to the front, as the user would by clicking it.
      const bringToFront = (tabId) =>
        extEval(`(async () => { const ext = globalThis.browser ?? chrome; const t = await ext.tabs.update(${tabId}, { active: true }); await ext.windows.update(t.windowId, { focused: true }); return true; })()`);

      await check('reading with no current tab uses the tab in front, with no prompt', async () => {
        // Headless browsers may report every window as focused, so put a user tab in front of both.
        await bringToFront(otherId);
        await bringToFront(notesId);
        await driver.activate(userNotes);
        const r = await mcp.call('read_page', { filter: 'interactive' });
        assert(!r.isError, r.text);
        const used = Number(/used the user's active tab (\d+)/.exec(r.text)?.[1]);
        assert([notesId, otherId].includes(used), `expected one of the user's tabs: ${r.text.slice(-300)}`);
        await noPrompt();
        return `tab ${used}`;
      });

      await check("type, click and wait in the user's own tab, with no prompt", async () => {
        await mcp.call('tab_select', { tabId: notesId, focus: false });
        snapshot = (await mcp.call('read_page', { filter: 'interactive' })).text;
        const t = await mcp.call('type_text', { ref: ref(/textbox "Title"/), text: 'Smoke note' });
        assert(/Value is now "Smoke note"/.test(t.text), t.text);
        const c = await mcp.call('click', { ref: ref(/button "Save note"/) });
        assert(!c.isError, c.text);
        const w = await mcp.call('wait_for', { text: 'Note saved: Smoke note', timeout: 5 });
        assert(!w.isError, w.text);
        await noPrompt();
      });

      await check('the indicator shows the client name on the tab in use only', async () => {
        const s = await indicatorOf(notesId);
        assert(s?.shown, `indicator not shown: ${JSON.stringify(s)}`);
        assert(s.client === CLIENT, `client "${s.client}"`);
        assert(s.styled, `indicator not styled (${s.styles})`);
        assert(['idle', 'busy'].includes(s.state), s.state);
        const other = await indicatorOf(otherId);
        assert(!other?.shown, `the other tab shows an indicator: ${JSON.stringify(other)}`);
        return `${s.state}: "${s.client} · ${s.action}" (${s.styles})`;
      });

      await check('screenshots leave out the indicator while the page shows it', async () => {
        const r = await mcp.call('screenshot', { format: 'png' });
        assert(r.image?.mimeType === 'image/png', r.text);
        const png = decodePng(Buffer.from(r.image.data, 'base64'));
        const mid = Math.floor(png.height / 2);
        const samples = [png.pixel(0, mid), png.pixel(1, mid), png.pixel(png.width - 1, mid), png.pixel(Math.floor(png.width / 2), png.height - 30)];
        assert(!samples.some(isGlow), `indicator in the agent's screenshot: ${JSON.stringify(samples)}`);
        const s = await indicatorOf(notesId);
        assert(s?.shown, 'indicator not restored after the capture');
        const live = decodePng(await driver.capture(userNotes));
        const liveMid = Math.floor(live.height / 2);
        const edge = [live.pixel(0, liveMid), live.pixel(1, liveMid), live.pixel(2, liveMid)];
        assert(edge.some(isGlow), `the page should show the glow: ${JSON.stringify(edge)}`);
        return `${png.width}×${png.height}, clean; page edge ${JSON.stringify(edge[0])}`;
      });

      await check('a tab in another window works by id', async () => {
        const r = await mcp.call('get_text', { tabId: otherId });
        assert(!r.isError && /Weekly planning/.test(r.text), r.text);
        await sleep(100);
        const first = await indicatorOf(notesId);
        assert(!first?.shown, 'the indicator left the previous tab');
      });

      await check("tab_close leaves the user's tab open", async () => {
        const r = await mcp.call('tab_close', { tabId: otherId });
        assert(r.isError && /left open/.test(r.text), r.text);
        assert((await tabIdOf('tab=other')) === otherId, 'the tab was closed');
      });

      await check('blocked sites are hidden and never scripted', async () => {
        const added = await extSend({ type: 'site_add', list: 'blocked', pattern: `localhost:${port}` });
        assert(added?.ok, JSON.stringify(added));
        const blocked = await driver.openPage(`${localSite}/notes?tab=blocked`);
        try {
          const id = await tabIdOf('tab=blocked');
          const list = await mcp.call('tabs_list');
          assert(list.text.includes(`[${id}] Blocked by the user; not available`) && !list.text.includes('tab=blocked'), list.text);
          const r = await mcp.call('read_page', { tabId: id });
          assert(r.isError && /blocked/.test(r.text), r.text);
          const links = await mcp.call('extract_links', { tabId: id });
          assert(links.isError && /blocked/.test(links.text), links.text);
          const select = await mcp.call('tab_select', { tabId: id });
          assert(select.isError && /blocked/.test(select.text) && !select.text.includes('localhost'), select.text);
          const nav = await mcp.call('navigate', { url: `${localSite}/second`, tabId: notesId });
          assert(nav.isError && /blocked/.test(nav.text), nav.text);
          const agent = await indicatorOf(id);
          assert(agent?.injected === false, `page agent present in a blocked tab: ${JSON.stringify(agent)}`);
        } finally {
          await extSend({ type: 'site_remove', list: 'blocked', pattern: `localhost:${port}` });
          await driver.closePage(blocked);
        }
      });

      await check('the indicator keeps its style on a page with a strict CSP', async () => {
        const csp = await driver.openPage(`${site}/csp`);
        try {
          const id = await tabIdOf('/csp');
          const r = await mcp.call('get_text', { tabId: id });
          assert(!r.isError && /Strict CSP page/.test(r.text), r.text);
          const s = await indicatorOf(id);
          assert(s?.shown && s.styled, JSON.stringify(s));
          return `styles via ${s.styles}`;
        } finally {
          await driver.closePage(csp);
          await sleep(200);
        }
      });

      await check('open an agent tab without a prompt', async () => {
        const r = await mcp.call('tab_open', { url: `${site}/` });
        assert(!r.isError && /Loaded/.test(r.text), r.text);
        await noPrompt();
      });

      await check('read_page returns an outline with refs', async () => {
        const r = await mcp.call('read_page');
        snapshot = r.text;
        assert(/heading "Smoke fixture" \[ref=[a-z0-9]{4}\.e\d+\] \[level=1\]/.test(snapshot), snapshot.slice(0, 800));
        assert(/textbox "Name" \[ref=[a-z0-9]{4}\.e\d+\]/.test(snapshot), 'missing Name textbox');
        assert(/combobox "Color".*options=\["Red", "Green", "Blue"\]/.test(snapshot), 'missing select');
        return `${snapshot.split('\n').length} lines`;
      });

      await check('read_page interactive filter is shorter', async () => {
        const r = await mcp.call('read_page', { filter: 'interactive' });
        assert(r.text.length < snapshot.length && /button "Send form"/.test(r.text), r.text);
      });

      await check('find ranks elements by words', async () => {
        const r = await mcp.call('find', { query: 'send form button' });
        assert(/button "Send form"/.test(r.text.split('\n')[1] ?? ''), r.text);
        const s = await mcp.call('find', { selector: '#agree' });
        assert(/checkbox "I agree"/.test(s.text), s.text);
      });

      await check('alert() is reported once per input and immediately restored, with a manual opt-out', async () => {
        const target = ref(/button "Test alert"/);
        for (const [name, args, expected] of [
          ['click', {}, 'Reported 1 restored'],
          ['press_key', { keys: 'Enter' }, 'Reported 2 restored'],
          ['click', { alerts: 'manual' }, 'Manual 2 restored'],
        ]) {
          const r = await mcp.call(name, { ref: target, ...args });
          assert(!r.isError, r.text);
          if (args.alerts) assert(!r.text.includes('Page alert'), r.text);
          else assert(r.text.includes('Page alert acknowledged: "Saved #' + expected.split(' ')[1] + '"'), r.text);
          const feedback = await mcp.call('get_text');
          assert(feedback.text.split(expected).length === 2 && feedback.text.indexOf(expected) < feedback.text.indexOf('Smoke fixture'), feedback.text.slice(0, 500));
        }
      });

      const approve = { type: 'confirm', action: 'accept', message: 'Publish draft?' };
      const decline = { type: 'confirm', action: 'cancel' };
      const author = { type: 'prompt', action: 'accept', message: 'Author?' };
      const custom = { ...author, text: PROMPT_REPLY };
      let questionRuns = 0;
      const questions = async (args, expected, shouldFail = false) => {
        const r = await mcp.call(args.keys ? 'press_key' : 'click', { ref: ref(/button "Test questions"/), ...args });
        const output = JSON.stringify(r);
        assert(!output.includes(PROMPT_REPLY) && !output.includes(PROMPT_DEFAULT), 'Prompt reply or default exposed in the tool result');
        assert(Boolean(r.isError) === shouldFail, r.text);
        if (shouldFail) assert(/confirm|prompt/i.test(r.text), r.text);
        else {
          if (args.dialogs) assert(/confirm/i.test(r.text) && /prompt/i.test(r.text), r.text);
          assert(r.text.includes('Draft checked') === (args.alerts !== 'manual'), r.text);
        }
        const feedback = await mcp.call('get_text');
        // A validation error before dispatch must not pass on the previous click's feedback.
        const status = 'Questions ' + (++questionRuns) + ' ' + expected + ' restored';
        assert(!feedback.isError && feedback.text.includes(status), `Expected "${status}", got ${feedback.text.slice(0, 160)}`);
      };

      await check('click and Enter answer chained dialogs independently of alert handling', async () => {
        await questions({ dialogs: [approve, custom] }, 'yes custom');
        await questions({ keys: 'Enter', alerts: 'manual', dialogs: [approve, author] }, 'yes default');
        await questions({ dialogs: [approve, { ...author, text: '' }] }, 'yes empty');
        await questions({ dialogs: [decline, author] }, 'no empty');
        await questions({ dialogs: [decline, { type: 'prompt', action: 'cancel' }] }, 'no cancel');
      });

      await check('unexpected dialogs cancel remaining answers and unused answers report an error', async () => {
        await questions({ dialogs: [] }, 'no cancel', true);
        await questions({ dialogs: [approve] }, 'yes cancel', true);
        await questions({ dialogs: [approve, { ...custom, message: 'author?' }] }, 'yes cancel', true);
        await questions({ dialogs: [{ ...approve, message: 'publish draft?' }, custom] }, 'no cancel', true);
        await questions({ keys: 'Enter', dialogs: [custom, custom] }, 'no cancel', true);
        await questions({ dialogs: [approve, author, custom] }, 'yes default', true);
        await questions({}, 'manual manual');
      });

      await check('Escape honors cancellation before closing a modal dialog', async () => {
        const open = await mcp.call('click', { ref: ref(/button "Test modal"/) });
        assert(!open.isError, open.text);
        for (const expected of ['visible', 'hidden']) {
          const key = await mcp.call('press_key', { keys: 'Escape' });
          assert(!key.isError, key.text);
          const state = await mcp.call('wait_for', { selector: '#notice[open]', state: expected, timeout: 1 });
          assert(!state.isError, key.text + ' ' + state.text);
        }
      });

      await check('type_text replaces the value and fires input events', async () => {
        const r = await mcp.call('type_text', { ref: ref(/textbox "Name"/), text: 'Ada Lovelace' });
        assert(/Value is now "Ada Lovelace"/.test(r.text), r.text);
        assert(/Typing 12/.test(r.text), `page script did not see input events: ${r.text}`);
      });

      await check('text and key tools protect sensitive or incompatible fields', async () => {
        const r = await mcp.call('type_text', { ref: ref(/textbox "Password"/), text: 'secret' });
        assert(r.isError && /password/i.test(r.text), r.text);
        const key = await mcp.call('press_key', { ref: ref(/textbox "Password"/), keys: 'Space' });
        assert(key.isError && /password/i.test(key.text), key.text);
        assert(!snapshot.includes('Sample month'), 'Payment select exposed its value');
        const payment = await mcp.call('fill_form', { fields: [{ ref: ref(/combobox "Expiry"/), value: '01' }] });
        assert(payment.isError && !payment.text.includes('Sample month'), payment.text);
        const checkbox = await mcp.call('type_text', { ref: ref(/checkbox "I agree"/), text: 'x' });
        assert(checkbox.isError && /not a text field/i.test(checkbox.text), checkbox.text);
      });

      await check('fill_form and press_key respect disabled option groups', async () => {
        const plan = ref(/combobox "Plan"/);
        const denied = await mcp.call('fill_form', { fields: [{ ref: plan, value: 'Legacy' }] });
        assert(denied.isError && /disabled/i.test(denied.text), denied.text);
        const after = await mcp.call('press_key', { ref: plan, keys: 'ArrowDown' });
        assert(!after.isError && /selected "Pro"/.test(after.text), after.text);
      });

      await check('fill_form sets select, checkbox, email and textarea', async () => {
        const r = await mcp.call('fill_form', {
          fields: [
            { ref: ref(/combobox "Color"/), value: 'Blue' },
            { ref: ref(/checkbox "I agree"/), value: true },
            { ref: ref(/textbox "Email"/), value: 'ada@example.com' },
            { ref: ref(/textbox "Notes"/), value: 'Line one\nLine two' },
          ],
        });
        assert(!r.isError && /Filled 4 field/.test(r.text) && /checked/.test(r.text), r.text);
      });

      await check('type into a contenteditable editor', async () => {
        const r = await mcp.call('type_text', { ref: ref(/textbox "Rich editor"/), text: 'Hello editor' });
        assert(!r.isError && /Hello editor/.test(r.text), r.text);
      });

      await check('click a button and wait for delayed text', async () => {
        const c = await mcp.call('click', { ref: ref(/button "Show message later"/) });
        assert(!c.isError, c.text);
        const w = await mcp.call('wait_for', { text: 'Delayed hello', timeout: 5 });
        assert(!w.isError && /Condition met/.test(w.text), w.text);
      });

      await check('get_text returns Markdown-like text', async () => {
        const r = await mcp.call('get_text', { links: true, region: 'all' });
        assert(/# Smoke fixture/.test(r.text) && /- Alpha/.test(r.text) && /\[Second page\]\(\/second\)/.test(r.text), r.text.slice(0, 600));
        const main = await mcp.call('get_text');
        assert(/# Smoke fixture/.test(main.text) && !/Second page/.test(main.text), `main region: ${main.text.slice(0, 400)}`);
      });

      await check('extract_links filters, deduplicates, paginates and supplies refs to batch', async () => {
        const links = async (args) => {
          const r = await mcp.call('extract_links', args);
          assert(!r.isError, r.text);
          return JSON.parse(r.text.split('\n')[0]);
        };
        const first = await links({ limit: 1 });
        assert(first.links[0]?.url === site + '/second' && first.nextOffset === 1, JSON.stringify(first));
        const next = await links({ offset: first.nextOffset });
        assert(next.links.length === 2 && next.links[0].url === site + '/third' && next.nextOffset === null, JSON.stringify(next));
        const external = await links({ scope: 'external', query: 'gUiDe' });
        assert(external.links.length === 1 && external.links[0].url === 'https://docs.example.org/start', JSON.stringify(external));
        const both = await links({ scope: 'same-origin', query: '/second', unique: false });
        assert(both.links.length === 2 && both.links[0].ref === first.links[0].ref, JSON.stringify(both));
        const batch = await mcp.call('batch', { steps: [
          { tool: 'find', args: { selector: 'footer' } },
          { tool: 'extract_links', args: { ref: '$prev.0', scope: 'same-origin' } },
          { tool: 'read_page', args: { ref: '$prev.0' } },
        ], output: 'last' });
        assert(!batch.isError && batch.text.includes('link "Another label"'), batch.text);
      });

      await check('scroll down and into view', async () => {
        const r = await mcp.call('scroll', { direction: 'down' });
        assert(/Scrolled down/.test(r.text), r.text);
        const top = await mcp.call('press_key', { keys: 'Home' });
        assert(!top.isError, top.text);
      });

      await check('screenshot returns an image', async () => {
        const r = await mcp.call('screenshot');
        assert(r.image && r.image.mimeType === 'image/jpeg', r.text);
        const bytes = Buffer.from(r.image.data, 'base64');
        assert(bytes[0] === 0xff && bytes[1] === 0xd8, 'not a JPEG');
        fs.writeFileSync(path.join(work, 'screenshot.jpg'), bytes);
        const el = await mcp.call('screenshot', { ref: ref(/heading "Smoke fixture"/), format: 'png' });
        assert(el.image?.mimeType === 'image/png', el.text);
        return `${bytes.length} bytes, ${r.text.split('\n')[0]}`;
      });

      await check('click by screenshot coordinates', async () => {
        const r = await mcp.call('find', { query: 'Second page link' });
        assert(/link "Second page"/.test(r.text), r.text);
        const shot = await mcp.call('screenshot');
        assert(shot.image, 'no screenshot');
        const hover = await mcp.call('hover', { x: 40, y: 30 });
        assert(!hover.isError, hover.text);
      });

      await check('Enter submits the form and the result page loads', async () => {
        const r = await mcp.call('press_key', { ref: ref(/textbox "Name"/), keys: 'Enter' });
        assert(/Pressed Enter|submitted the form/.test(r.text) && /navigated to .*\/submit\?/.test(r.text), r.text);
        const t = await mcp.call('get_text');
        assert(/name=Ada Lovelace/.test(t.text) && /color=b/.test(t.text) && /agree=on/.test(t.text) && /email=ada@example.com/.test(t.text), t.text);
      });

      await check('navigate back', async () => {
        const r = await mcp.call('navigate', { action: 'back' });
        assert(!r.isError && /Smoke fixture|Trap Smoke Fixture|Typing/.test(r.text), r.text);
      });

      await check('target=_blank link opens a new agent tab', async () => {
        const s = await mcp.call('read_page', { filter: 'interactive' });
        snapshot = s.text;
        const r = await mcp.call('click', { ref: ref(/link "Open third in new tab"/) });
        assert(/new tab \d+/.test(r.text), r.text);
        const tabs = await mcp.call('tabs_list');
        assert(/\* \[\d+\] Third/.test(tabs.text), tabs.text);
        const closed = await mcp.call('tab_close');
        assert(/Closed tab/.test(closed.text), closed.text);
      });

      await check('a redirect to another origin loads with no prompt', async () => {
        const r = await mcp.call('navigate', { url: `${site}/redirect` });
        assert(!r.isError && r.text.includes(`Loaded ${otherSite}/second`), r.text);
        await noPrompt();
      });

      await check('non-web URLs are refused', async () => {
        const r = await mcp.call('navigate', { url: 'javascript:alert(1)' });
        assert(r.isError && /Only http and https/.test(r.text), r.text);
        const f = await mcp.call('navigate', { url: 'file:///etc/hosts' });
        assert(f.isError, f.text);
      });

      await check('batch runs several steps', async () => {
        await mcp.call('navigate', { url: `${site}/` });
        const r = await mcp.call('batch', { steps: [{ tool: 'find', args: { query: 'Name' } }, { tool: 'get_text', args: { maxChars: 500 } }] });
        assert(!r.isError && /Step 2 \(get_text\)/.test(r.text), r.text);
      });

      // ---- Dashboard fixture: waits, main content, tables, refs and batch (0.3).
      const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      /** The JSON body of extract_table, without the summary line and the tab line. */
      const tableJson = (text) => JSON.parse(text.slice(text.indexOf('\n') + 1).replace(/\n\nTab \d+: [^\n]*$/, ''));
      let appId = null;
      const useApp = async () => {
        if (appId == null) throw new Error('the dashboard tab did not open');
        await mcp.call('tab_select', { tabId: appId, focus: true });
      };

      await check('a SPA title that starts as the URL settles before navigate returns', async () => {
        const r = await mcp.call('tab_open', { url: `${site}/app` });
        assert(!r.isError, r.text);
        appId = Number(/Opened tab (\d+)/.exec(r.text)?.[1]);
        assert(/Title: "Dashboard — Sales"/.test(r.text), r.text);
        assert(!/\n\nTab \d+:/.test(r.text), `the tab is named twice: ${r.text}`);
      });

      await check('navigate waitFor waits for delayed rows to finish rendering', async () => {
        await useApp();
        const r = await mcp.call('navigate', { action: 'reload', waitFor: { selector: '#results li', minCount: 5, stableMs: 300, timeout: 10 } });
        assert(!r.isError && /Condition met .*no changes for 300 ms/.test(r.text), r.text);
        const lines = await mcp.call('get_text', { grep: 'region$' });
        assert(/5 matching lines/.test(lines.text), lines.text);
      });

      await check('find scopes selector and exact names to one card', async () => {
        snapshot = (await mcp.call('find', { selector: '#card-a' })).text;
        const card = ref(/\[ref=/);
        const buttons = await mcp.call('find', { ref: card, selector: 'button' });
        assert(buttons.text.includes('Refresh A') && !buttons.text.includes('Apply'), buttons.text);
        const exact = await mcp.call('find', { ref: card, query: ' refresh   a ', exact: true });
        assert(exact.text.includes('button "Refresh A"'), exact.text);
        const miss = await mcp.call('find', { ref: card, query: 'Refresh', exact: true });
        assert(!miss.isError && !/Unnamed controls|\[ref=/.test(miss.text), miss.text);
      });

      await check('wait_for text inside a selector ignores the same text elsewhere', async () => {
        await useApp();
        const miss = await mcp.call('wait_for', { selector: '#card-a', text: 'Ready', timeout: 1 });
        show('wait_for timeout', miss.text);
        assert(miss.isError && /does appear elsewhere on the page, outside "#card-a"/.test(miss.text), miss.text);
        snapshot = (await mcp.call('read_page', { filter: 'interactive' })).text;
        const c = await mcp.call('click', { ref: ref(/button "Refresh A"/), waitFor: { selector: '#card-a', text: 'Ready', timeout: 5 } });
        assert(!c.isError && /Condition met/.test(c.text), c.text);
        const far = await mcp.call('wait_for', { selector: '#orders', text: 'Order', state: 'inViewport', timeout: 0.5 });
        assert(far.isError && /outside the viewport/.test(far.text) && !/elsewhere/.test(far.text), far.text);
        const near = await mcp.call('wait_for', { selector: 'h1', state: 'inViewport', timeout: 2 });
        assert(!near.isError, near.text);
      });

      await check('read_page shows the main content first and collapses the sidebar', async () => {
        await useApp();
        const r = await mcp.call('read_page');
        show('read_page (dashboard)', r.text);
        const mainAt = r.text.indexOf('heading "Dashboard"');
        const outside = r.text.indexOf('Outside main:');
        assert(mainAt >= 0 && outside > mainAt, r.text.slice(0, 800));
        assert(/navigation "Sidebar" \[ref=[a-z0-9]{4}\.e\d+\] \(collapsed: .*pass this ref to read it\)/.test(r.text), r.text.slice(outside, outside + 400));
        assert(!/link "Report 14"/.test(r.text), 'the sidebar was not collapsed');
        const all = await mcp.call('read_page', { region: 'all' });
        assert(/link "Report 14"/.test(all.text), 'region all should expand the sidebar');
      });

      await check('get_text reads the main content and flags lazy table rows', async () => {
        await useApp();
        const r = await mcp.call('get_text');
        show('get_text (dashboard)', r.text);
        assert(/# Dashboard/.test(r.text) && !/Report 14/.test(r.text), r.text.slice(0, 400));
        assert(/Table \[ref=[a-z0-9]{4}\.e\d+\] has \d+ empty rows? .*Use extract_table/.test(r.text), r.text.slice(-700));
        const all = await mcp.call('get_text', { region: 'all' });
        assert(/Report 14/.test(all.text), 'region all misses the sidebar');
      });

      await check('get_text grep shows matching lines with context, runs in bounded time and refuses back-references', async () => {
        await useApp();
        const g = await mcp.call('get_text', { grep: 'order #100[12]', context: 1 });
        show('get_text grep', g.text);
        assert(/2 matching lines for \/order #100\[12\]\/i in the main content/.test(g.text) && /> .*Order #1001/.test(g.text), g.text);
        const started = Date.now();
        const slow = await mcp.call('get_text', { grep: '(a+)+$', region: 'all' });
        assert(!slow.isError && Date.now() - started < 5000, slow.text);
        const backref = await mcp.call('get_text', { grep: '(a)\\1' });
        assert(backref.isError && /does not support back-references/.test(backref.text), backref.text);
        const invalid = await mcp.call('get_text', { grep: 'total (' });
        assert(invalid.isError && /Invalid grep pattern/.test(invalid.text), invalid.text);
      });

      await check('find with a role word needs the name to match', async () => {
        await useApp();
        const r = await mcp.call('find', { query: 'Apply button' });
        assert(/button "Apply"/.test(r.text.split('\n')[1] ?? '') && !/Reset|Export/.test(r.text), r.text);
        const none = await mcp.call('find', { query: 'Delete button' });
        show('find with no match', none.text);
        assert(/Nothing matches "Delete button"/.test(none.text) && /button \[ref=[a-z0-9]{4}\.e\d+\] at \(\d+, \d+\)/.test(none.text), none.text);
        const role = await mcp.call('find', { query: 'menuitemcheckbox' });
        assert(/menuitemcheckbox "Show totals"/.test(role.text), role.text);
      });

      await check('click reports how the control changed', async () => {
        await useApp();
        snapshot = (await mcp.call('read_page', { filter: 'interactive' })).text;
        const t = await mcp.call('click', { ref: ref(/menuitemcheckbox "Show totals"/) });
        show('click state change', t.text);
        assert(/Clicked menuitemcheckbox "Show totals".*; it is now checked/.test(t.text), t.text);
        const once = await mcp.call('click', { ref: ref(/button "Submit once"/) });
        assert(/it is now disabled/.test(once.text), once.text);
        const gone = await mcp.call('click', { ref: ref(/button "Dismiss notice"/) });
        assert(/it was removed from the page/.test(gone.text), gone.text);
      });

      await check('extract_table scrolls lazy rows in and converts numbers and trend badges', async () => {
        await useApp();
        const r = await mcp.call('extract_table', { selector: '#sales', timeout: 20 });
        show('extract_table (lazy rows)', r.text.split('\n').slice(0, 4).join('\n'));
        assert(!r.isError && /^Table .*30 rows × 3 columns from 1 page, complete\./.test(r.text), r.text.slice(0, 400));
        const data = tableJson(r.text);
        const first = JSON.stringify(data.rows[0]);
        assert(first === '{"Name":"Store 1","Visits":1037,"Change":{"value":3,"delta":"+1.5%"}}', first);
        assert(JSON.stringify(data.rows[1].Change) === '{"value":6,"delta":"-3.0%"}', JSON.stringify(data.rows[1]));
        assert(new Set(data.rows.map((x) => x.Name)).size === 30 && data.rows.every((x) => typeof x.Visits === 'number'), 'missing or repeated rows');
        return `${data.rows.length} rows`;
      });

      await check('extract_table reads an ARIA grid; hidden text stays out', async () => {
        await useApp();
        const r = await mcp.call('extract_table', { selector: '#trends' });
        const data = tableJson(r.text);
        assert(JSON.stringify(data.columns) === '["Metric","Value"]', r.text);
        assert(JSON.stringify(data.rows[0].Value) === '{"value":1204,"delta":"+12%"}', JSON.stringify(data.rows));
        assert(JSON.stringify(data.rows[1].Value) === '{"value":89,"delta":"-40.3%"}', JSON.stringify(data.rows));
        assert(!/hidden note/.test(r.text), r.text);
      });

      let kpiId = null;
      await check('a change badge before the value: get_text and extract_table keep them apart', async () => {
        const opened = await mcp.call('tab_open', { url: `${site}/kpi` });
        assert(!opened.isError, opened.text);
        kpiId = Number(/Opened tab (\d+)/.exec(opened.text)?.[1]);
        const text = await mcp.call('get_text', { region: 'all' });
        show('get_text (badge before value)', text.text.split('\n').filter((l) => /Store/.test(l)).join('\n'));
        assert(/↓40\.3% · 89/.test(text.text) && /↑>1,000\.0% · 12,345/.test(text.text) && /\[icon\] 7\.5% · 310/.test(text.text), text.text);
        assert(!/Store Alpha\s*Store Alpha/.test(text.text), `alt text repeated: ${text.text}`);
        const r = await mcp.call('extract_table', { selector: '#kpi' });
        const data = tableJson(r.text);
        show('extract_table (badge before value)', JSON.stringify(data.rows));
        assert(data.complete === true, r.text);
        assert(JSON.stringify(data.rows[0]) === '{"Store":"Store Alpha","Visits":{"value":89,"delta":"-40.3%"}}', JSON.stringify(data.rows[0]));
        assert(JSON.stringify(data.rows[1].Visits) === '{"value":12345,"delta":">+1,000.0%"}', JSON.stringify(data.rows[1]));
        assert(JSON.stringify(data.rows[2].Visits) === '{"value":310,"delta":"[icon] 7.5%"}', JSON.stringify(data.rows[2]));
        const outline = await mcp.call('read_page', {});
        assert(/Store Alpha/.test(outline.text) && !/Store Alpha\s*Store Alpha/.test(outline.text), outline.text);
      });

      await check('extract_table marks a grid that renders fewer rows than aria-rowcount as partial', async () => {
        const r = await mcp.call('extract_table', { selector: '#feed' });
        const data = tableJson(r.text);
        assert(data.complete === false && data.rows.length === 2 && /aria-rowcount/.test(data.notes.join(' ')), r.text);
      });

      await check('stableMs ignores a ticking sibling; inViewport respects a clipping panel', async () => {
        const w = await mcp.call('wait_for', { selector: '#kpi', stableMs: 600, timeout: 5 });
        assert(!w.isError && /no changes for 600 ms/.test(w.text), w.text);
        const busy = await mcp.call('wait_for', { selector: '#board', stableMs: 600, timeout: 2 });
        assert(busy.isError && /changed .* stableMs needs 600 ms/.test(busy.text), busy.text);
        const clipped = await mcp.call('wait_for', { selector: '#deep', state: 'inViewport', timeout: 1 });
        assert(clipped.isError && /1 visible, 0 in the viewport/.test(clipped.text), clipped.text);
        await mcp.call('tab_close', { tabId: kpiId });
      });

      await check('extract_table follows "Next page" until it is disabled, without duplicates', async () => {
        await useApp();
        const r = await mcp.call('extract_table', { selector: '#orders', pages: { next: 'Next page', max: 5 } });
        const data = tableJson(r.text);
        assert(data.pages === 3 && data.complete === true && data.rows.length === 12, r.text);
        assert(new Set(data.rows.map((x) => x.Order)).size === 12 && data.rows[0].Total === 1250, JSON.stringify(data.rows.slice(0, 2)));
        const back = await mcp.call('extract_table', { selector: '#orders', pages: { next: 'Previous page', max: 2 }, format: 'csv' });
        show('extract_table (pages, CSV)', back.text);
        assert(/from 2 pages, incomplete/.test(back.text) && /Stopped after pages\.max 2/.test(back.text), back.text);
        assert(back.text.split('\n')[2] === 'Order,Total', back.text);
      });

      await check('refs from an earlier load or another tab fail with a hint', async () => {
        await useApp();
        snapshot = (await mcp.call('read_page', { filter: 'interactive' })).text;
        const old = ref(/button "Apply"/);
        await mcp.call('navigate', { action: 'reload' });
        const stale = await mcp.call('click', { ref: old });
        show('stale ref', stale.text);
        assert(stale.isError && /another page or an earlier load of this page/.test(stale.text), stale.text);
        snapshot = (await mcp.call('read_page', { filter: 'interactive' })).text;
        const fresh = ref(/button "Apply"/);
        const second = await mcp.call('tab_open', { url: `${site}/second` });
        const secondId = Number(/Opened tab (\d+)/.exec(second.text)?.[1]);
        try {
          const cross = await mcp.call('click', { ref: fresh });
          assert(cross.isError && new RegExp(`is from tab ${appId}, not tab ${secondId}\\. Pass tabId ${appId}`).test(cross.text), cross.text);
        } finally {
          await mcp.call('tab_close', { tabId: secondId });
        }
      });

      await check('batch passes refs with $prev and names the tab once', async () => {
        await useApp();
        const r = await mcp.call('batch', {
          steps: [{ tool: 'find', args: { query: 'Apply button' } }, { tool: 'click', args: { ref: '$prev.0' } }, { tool: 'get_text', args: { grep: 'filters applied' } }],
        });
        assert(!r.isError && /\n\nStep 2 \(click\): Clicked button "Apply"/.test(r.text) && /\n\nStep 3 \(get_text\): 1 matching line/.test(r.text), r.text);
        show('batch', r.text);
        assert((r.text.match(/^Tab \d+: /gm) ?? []).length === 1, r.text);
        const last = await mcp.call('batch', { steps: [
          { tool: 'find', args: { query: 'Reset button' } },
          { tool: 'get_text', args: { grep: 'filters applied' } },
          { tool: 'click', args: { ref: '$step.1.0' } },
        ], output: 'last' });
        assert(!last.isError && /output of 2 steps omitted/.test(last.text) && !/Step 1 \(find\):/.test(last.text) && /Step 3 \(click\): Clicked button "Reset"/.test(last.text), last.text);
      });

      await check('scroll moves the panel of an app whose window does not scroll', async () => {
        await useApp();
        const nav = await mcp.call('navigate', { url: `${site}/panel` });
        assert(!nav.isError, nav.text);
        const r = await mcp.call('scroll', { direction: 'down' });
        show('scroll (panel)', r.text);
        assert(/Scrolled down \d+px in main/.test(r.text) && /Window: does not scroll/.test(r.text), r.text);
        const shot = await mcp.call('screenshot');
        assert(/Scroll container main/.test(shot.text), shot.text);
      });

      await check('upload_file fills hidden and multiple file inputs with the exact bytes', async () => {
        await useApp();
        const nav = await mcp.call('navigate', { url: `${site}/upload` });
        assert(!nav.isError, nav.text);
        const sha = (b) => crypto.createHash('sha256').update(b).digest('hex').slice(0, 16);
        const several = await mcp.call('upload_file', { files: ['clip.mp4'] });
        assert(several.isError && /3 file inputs match/.test(several.text), several.text);
        snapshot = (await mcp.call('read_page')).text;
        const big = await mcp.call('upload_file', { files: ['clip.mp4'], ref: ref(/button "Select video"/), waitFor: { text: 'Received:' } });
        assert(!big.isError && /Added "clip\.mp4" \(7\.3 MB\)/.test(big.text), big.text);
        const first = await mcp.call('get_text');
        assert(first.text.includes(`video clip.mp4 video/mp4 ${video.length} ${sha(video)}`), first.text);
        const inputs = (await mcp.call('find', { selector: 'input[type=file]' })).text;
        const at = (name) => new RegExp(`"${name}[^\\n]*\\[ref=([a-z0-9]{4}\\.e\\d+)\\]`).exec(inputs)?.[1];
        const two = await mcp.call('upload_file', { files: ['um.jpg', 'dois.png'], ref: at('Photos'), waitFor: { text: 'dois.png' } });
        assert(!two.isError, `${two.text}\n${inputs}`);
        const second = await mcp.call('get_text');
        assert(second.text.includes(`photos um.jpg image/jpeg 3 ${sha('one')}; photos dois.png image/png 3 ${sha('two')}`), second.text);
        const many = await mcp.call('upload_file', { files: ['um.jpg', 'dois.png'], ref: ref(/button "Select video"/) });
        assert(many.isError && /takes one file, not 2/.test(many.text), many.text);
        const disabled = await mcp.call('upload_file', { files: ['um.jpg'], ref: at('Contract') });
        assert(disabled.isError && /disabled/.test(disabled.text), disabled.text);
        const outside = await mcp.call('upload_file', { files: ['../config/hub.secret'] });
        assert(outside.isError && /plain file names/.test(outside.text), outside.text);
        return `${video.length} bytes`;
      });

      await check('screenshot: clip, save to the configured folder, and focus false', async () => {
        await useApp();
        const outside = await mcp.call('screenshot', { clip: { x: 99999, y: 0, width: 10, height: 10 } });
        assert(outside.isError && /outside the viewport/.test(outside.text), outside.text);
        const clip = await mcp.call('screenshot', { clip: { x: 0, y: 0, width: 200, height: 100 }, format: 'png' });
        const png = decodePng(Buffer.from(clip.image.data, 'base64'));
        assert(png.width === 200 && png.height === 100, `${png.width}×${png.height}: ${clip.text}`);
        const saved = await mcp.call('screenshot', { path: 'smoke-panel.png' });
        assert(!saved.isError && saved.image && fs.existsSync(path.join(shotDir, 'smoke-panel.png')), saved.text);
        const again = await mcp.call('screenshot', { path: 'smoke-panel.png' });
        assert(again.isError && /already exists/.test(again.text), again.text);
        const escape = await mcp.call('screenshot', { path: '../escape.png' });
        assert(escape.isError && !fs.existsSync(path.join(work, 'escape.png')), escape.text);
        const bg = await mcp.call('tab_open', { url: `${site}/second`, background: true });
        const bgId = Number(/Opened tab (\d+)/.exec(bg.text)?.[1]);
        try {
          const refused = await mcp.call('screenshot', { focus: false });
          assert(refused.isError && /focus:true/.test(refused.text), refused.text);
          const active = await extEval(`(globalThis.browser ?? chrome).tabs.get(${bgId}).then((t) => t.active)`);
          assert(active === false, 'the background tab was brought forward');
        } finally {
          await mcp.call('tab_close', { tabId: bgId });
        }
      });

      await check('same-name sessions are told apart; an ended session gives its tabs back', async () => {
        const mcp2 = startMcp(mcpEnv);
        let stopped = false;
        try {
          await mcp2.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'trap-smoke', title: CLIENT, version: '1' } });
          const opened = await mcp2.call('tab_open', { url: `${site}/second?tab=second-agent` });
          assert(!opened.isError, opened.text);
          const id = Number(/Opened tab (\d+)/.exec(opened.text)?.[1]);
          const status = await mcp.call('browser_status');
          assert(new RegExp(`This session: ${esc(CLIENT)} · [0-9a-z]{4}`).test(status.text), status.text);
          assert(new RegExp(`Other agent sessions on this hub: .*${esc(CLIENT)} · [0-9a-z]{4}`).test(status.text), status.text);
          const list = await mcp.call('tabs_list');
          show('browser_status with a namesake', status.text);
          assert(new RegExp(`Not listed: 1 tab of other agent sessions \\(${esc(CLIENT)} · [0-9a-z]{4}: 1\\)`).test(list.text), list.text);
          const denied = await mcp.call('read_page', { tabId: id });
          assert(denied.isError && /belongs to another agent session/.test(denied.text), denied.text);
          await mcp2.stop();
          stopped = true;
          let after = null;
          for (let i = 0; i < 40 && !after?.text.includes(`[${id}]`); i++) {
            await sleep(150);
            after = await mcp.call('tabs_list');
          }
          assert(after.text.includes(`[${id}] Second`) && /the user's tab/.test(after.text.split('\n').find((l) => l.includes(`[${id}]`)) ?? ''), after.text);
          const read = await mcp.call('get_text', { tabId: id });
          assert(!read.isError && /Hello from the second page/.test(read.text), read.text);
          await mcp.call('tab_close', { tabId: id, force: true });
        } finally {
          if (!stopped) await mcp2.stop().catch(() => {});
        }
      });

      if (EXTRA_URL) {
        await check(`real page: ${EXTRA_URL}`, async () => {
          const t0 = Date.now();
          const open = await mcp.call('navigate', { url: EXTRA_URL });
          assert(!open.isError, open.text);
          const t1 = Date.now();
          const outline = await mcp.call('read_page');
          const t2 = Date.now();
          const text = await mcp.call('get_text', { maxChars: 4000 });
          const t3 = Date.now();
          const shot = await mcp.call('screenshot');
          const t4 = Date.now();
          assert(!outline.isError && !text.isError && shot.image, outline.text.slice(0, 300));
          return `load ${t1 - t0} ms, read_page ${t2 - t1} ms (${outline.text.length} chars), get_text ${t3 - t2} ms, screenshot ${t4 - t3} ms`;
        });
      }

      if (SHOTS && driver.screenshot) {
        await check('capture UI screenshots', async () => {
          // The indicator during a real, ongoing action in the user's own tab.
          await driver.activate(userNotes);
          await mcp.call('tab_select', { tabId: notesId, focus: false });
          await mcp.call('navigate', { url: `${site}/notes?tab=notes&delay=5000` });
          snapshot = (await mcp.call('read_page', { filter: 'interactive' })).text;
          await mcp.call('type_text', { ref: ref(/textbox "Title"/), text: 'Release checklist' });
          await mcp.call('click', { ref: ref(/button "Save note"/) });
          const waiting = mcp.call('wait_for', { text: 'Note saved', timeout: 15 });
          await sleep(700);
          await driver.screenshot(userNotes, path.join(SHOTS, 'indicator.png'), { width: 1100, height: 620, scale: 2 });
          await driver.screenshot(userNotes, path.join(work, 'indicator-narrow.png'), { width: 400, height: 560, scale: 2 });
          const popupPage = await driver.openExtensionPage('ui/popup.html');
          await sleep(500);
          const popupHeight = await driver.eval(popupPage, 'Math.ceil(document.body.getBoundingClientRect().height)');
          await driver.screenshot(popupPage, path.join(SHOTS, 'popup.png'), { width: 348, height: popupHeight });
          const w = await waiting;
          assert(!w.isError, w.text);
          const optionsPage = await driver.openExtensionPage('ui/options.html#welcome');
          await driver.eval(optionsPage, `(document.getElementById('welcome').hidden = false, true)`);
          await driver.screenshot(optionsPage, path.join(work, 'options.png'), { width: 900, height: 2000, scale: 1 });
          const box = await driver.eval(optionsPage, `(() => { const r = document.getElementById('access').getBoundingClientRect(); return { x: r.x, y: r.y + scrollY, width: r.width, height: r.height }; })()`);
          await driver.screenshot(optionsPage, path.join(SHOTS, 'access.png'), { width: 900, height: 2000, scale: 2, clip: box });
          await driver.activate(userNotes);
          return `${SHOTS} (narrow indicator and full options page in ${work})`;
        });
      }

      await check("Stop on the user's tab ends the action and pauses every agent", async () => {
        await driver.activate(userNotes);
        await mcp.call('tab_select', { tabId: notesId, focus: false });
        const pending = mcp.call('wait_for', { text: 'never appears', timeout: 20 });
        let s = null;
        for (let i = 0; i < 40 && !s?.stop; i++) {
          await sleep(100);
          s = await indicatorOf(notesId);
        }
        assert(s?.stop, `no Stop button: ${JSON.stringify(s)}`);
        try {
          await driver.click(userNotes, s.stop.x + s.stop.width / 2, s.stop.y + s.stop.height / 2);
          const r = await pending;
          assert(r.isError && /paused/i.test(r.text), `the running wait did not end: ${r.text}`);
          const after = await indicatorOf(notesId);
          assert(after?.state === 'stopped' && after.shown, `no Stopped confirmation: ${JSON.stringify(after)}`);
          const blocked = await mcp.call('read_page');
          assert(blocked.isError && /paused/.test(blocked.text), blocked.text);
          const state = await extSend({ type: 'get_state' });
          assert(state?.result?.paused === true, 'not paused');
        } finally {
          await extSend({ type: 'set_paused', paused: false });
        }
        const ok = await mcp.call('get_text', { maxChars: 500 });
        assert(!ok.isError, ok.text);
        await sleep(5200);
        const gone = await indicatorOf(notesId);
        assert(gone?.state !== 'stopped', `the Stopped confirmation should clear: ${JSON.stringify(gone)}`);
      });
    }

    if (MODE !== 'default') {
      console.log('\n  Restricted access: ask per site, agent and shared tabs only');
      await extSend({ type: 'settings_set', settings: { siteMode: 'ask', tabScope: 'agent' } });
      notesId ??= await tabIdOf('tab=notes');

      await check('restricted: user tabs are neither listed nor usable', async () => {
        const list = await mcp.call('tabs_list');
        assert(/only tabs you open and tabs the user shares; new sites need the user's approval/.test(list.text), list.text);
        assert(!list.text.includes(`[${notesId}]`), list.text);
        const r = await mcp.call('read_page', { tabId: notesId });
        assert(r.isError && /limited agents to tabs they open/.test(r.text), r.text);
      });

      await check('restricted: a new site asks first (allow until restart)', async () => {
        const r = await callWithPrompt(driver, mcp, 'tab_open', { url: `${site}/` }, 'session');
        assert(!r.isError && /Loaded/.test(r.text), r.text);
      });

      await check('restricted: a redirect to a new origin asks again; denial is reported', async () => {
        const r = await callWithPrompt(driver, mcp, 'navigate', { url: `${site}/redirect` }, 'deny');
        assert(r.isError && /denied access to http:\/\/127\.0\.0\.1:\d+/.test(r.text), r.text);
        const read = await mcp.call('get_text');
        assert(read.isError && /denied/.test(read.text), `content should stay blocked: ${read.text}`);
      });

      await check('restricted: a tab the user shares becomes usable', async () => {
        const stale = await extSend({ type: 'share_tab', tabId: notesId, share: true, origin: otherSite });
        assert(!stale.ok && /site changed/.test(stale.error), JSON.stringify(stale));
        const shared = await extSend({ type: 'share_tab', tabId: notesId, share: true, origin: site });
        assert(shared?.ok, JSON.stringify(shared));
        const r = await mcp.call('get_text', { tabId: notesId });
        assert(!r.isError && /Weekly planning/.test(r.text), r.text);
        const list = await mcp.call('tabs_list');
        assert(list.text.includes(`[${notesId}]`) && /shared by the user/.test(list.text), list.text);
        await extSend({ type: 'share_tab', tabId: notesId, share: false });
      });

      await check('restricted: the toolbar switch pauses tools until resumed', async () => {
        await extSend({ type: 'set_paused', paused: true });
        const r = await mcp.call('read_page');
        assert(r.isError && /paused/.test(r.text), r.text);
        await extSend({ type: 'set_paused', paused: false });
        await mcp.call('navigate', { url: `${site}/` });
        const ok = await mcp.call('read_page', { filter: 'interactive' });
        assert(!ok.isError, ok.text);
      });

      await check('restricted: tabs outside the scope stay out of reach', async () => {
        const r = await mcp.call('read_page', { tabId: 999999 });
        assert(r.isError && /no longer exists|not available/.test(r.text), r.text);
      });
    }
  } finally {
    const failed = results.filter((r) => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} checks passed.`);
    if (failed.length) console.log(`MCP server log:\n${mcp.stderr.split('\n').slice(-20).join('\n')}`);
    await driver.close().catch(() => {});
    await mcp.stop().catch(() => {});
    fixture.close();
    fixture2.close();
    if (!KEEP) fs.rmSync(work, { recursive: true, force: true });
    else console.log(`Kept ${work}`);
    process.exitCode = failed.length ? 1 : 0;
  }
}

main().catch((err) => {
  console.error(`smoke test failed: ${err.stack || err}`);
  process.exit(1);
});
