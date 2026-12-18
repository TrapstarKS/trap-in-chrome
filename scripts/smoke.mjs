#!/usr/bin/env node
// End-to-end smoke test: real browser + built extension + MCP server over stdio.
// Uses a throwaway browser profile and a local fixture site. Nothing touches your profile.
//
// Usage: node scripts/smoke.mjs [--browser chrome|opera|firefox] [--headful] [--keep] [--shots dir] [--url https://…]
// Env:   CHROME_PATH, OPERA_PATH, FIREFOX_PATH to override browser locations.
import { spawn, spawnSync } from 'node:child_process';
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
const SHOTS = opt('shots', null);
const EXTRA_URL = opt('url', null); // optional real-world page for a timing check
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  firefox: [process.env.FIREFOX_PATH, '/Applications/Firefox.app/Contents/MacOS/firefox', '/usr/bin/firefox', 'C:\\Program Files\\Mozilla Firefox\\firefox.exe'],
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

// ---------------------------------------------------------------------------
// Fixture site.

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
  <label><input type="checkbox" name="agree" id="agree"> I agree</label>
  <label>Notes <textarea name="notes" id="notes"></textarea></label>
  <button type="submit">Send form</button>
</form>
<button id="later" type="button">Show message later</button>
<div id="out" role="status"></div>
<div contenteditable="true" id="editor" aria-label="Rich editor"></div>
<ul><li>Alpha</li><li>Beta</li><li>Gamma</li></ul>
<div class="tall"></div>
<p id="bottom">Bottom of the page</p>
</main>
<script>
document.getElementById('later').addEventListener('click', () => {
  document.getElementById('out').textContent = 'Working…';
  setTimeout(() => { document.getElementById('out').textContent = 'Delayed hello'; }, 600);
});
document.getElementById('name').addEventListener('input', (e) => { document.title = 'Typing ' + e.target.value.length; });
</script>
</body></html>`;

function startFixture() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://x');
      const html = (body, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(body);
      };
      if (url.pathname === '/') return html(PAGE);
      if (url.pathname === '/second') return html('<!doctype html><title>Second</title><h1>Second page</h1><p>Hello from the second page.</p>');
      if (url.pathname === '/third') return html('<!doctype html><title>Third</title><h1>Third page</h1>');
      if (url.pathname === '/submit') {
        const items = [...url.searchParams].map(([k, v]) => `<li>${k}=${v.replace(/</g, '&lt;')}</li>`).join('');
        return html(`<!doctype html><title>Submitted</title><h1>Submitted</h1><ul>${items}</ul>`);
      }
      if (url.pathname === '/redirect') {
        res.writeHead(302, { Location: `http://localhost:${server.address().port}/second` });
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
    return sessionId;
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

  async screenshot(sessionId, file, { width, height, scale = 2 }) {
    await this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false }, sessionId);
    await sleep(400);
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' }, sessionId);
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
async function callWithPrompt(driver, mcp, tool, toolArgs, answer) {
  const pending = mcp.call(tool, toolArgs);
  const page = await driver.findPage('ui/prompt.html');
  await sleep(300);
  if (SHOTS && driver.screenshot && !fs.existsSync(path.join(SHOTS, 'prompt.png'))) {
    await driver.screenshot(page, path.join(SHOTS, 'prompt.png'), { width: 440, height: 400 });
  }
  await driver.eval(page, `document.getElementById(${JSON.stringify(answer)}).click(), true`);
  return pending;
}

async function main() {
  const exe = findBrowser(BROWSER);
  console.log(`Smoke test with ${BROWSER} (${exe})`);
  spawnSync(process.execPath, [path.join(root, 'scripts', 'build.mjs')], { stdio: 'inherit' });
  const extDir = path.join(root, 'dist', BROWSER === 'firefox' ? 'firefox' : 'chromium');

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'trap-smoke-'));
  const profile = path.join(work, 'profile');
  fs.mkdirSync(profile);
  const fixture = await startFixture();
  const site = `http://127.0.0.1:${fixture.address().port}`;
  const bridgePort = await freePort();
  const mcp = startMcp({ TRAP_IN_CHROME_HOME: path.join(work, 'config'), TRAP_IN_CHROME_PORT: String(bridgePort), TRAP_IN_CHROME_LOG: 'info' });
  const driver = BROWSER === 'firefox' ? new BidiDriver(exe, profile) : new CdpDriver(exe, profile);

  try {
    const init = await mcp.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'smoke-test', version: '1' } });
    assert(init.result?.serverInfo?.name === 'trap-in-chrome', 'MCP initialize failed');
    console.log(`  browser: ${await driver.start()}`);
    console.log(`  extension: ${await driver.loadExtension(extDir)}`);
    await sleep(1500);

    let popup;
    await check('pair through the extension popup', async () => {
      const status = await mcp.call('browser_status');
      const code = /code ([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(status.text)?.[1];
      assert(code, `no pairing code in: ${status.text}`);
      popup = await driver.openExtensionPage('ui/options.html');
      await driver.eval(popup, `chrome.storage.local.set({ settings: { port: ${bridgePort} } }).then(() => true)`.replace('chrome.', '(globalThis.browser ?? chrome).'));
      popup = await driver.openExtensionPage('ui/popup.html');
      const reply = await driver.eval(
        popup,
        `(async () => { const ext = globalThis.browser ?? chrome; return ext.runtime.sendMessage({ type: 'pair', code: ${JSON.stringify(code)} }); })()`,
      );
      assert(reply?.ok, `pairing failed: ${reply?.error}`);
      const after = await mcp.call('browser_status');
      assert(/connected/.test(after.text), after.text);
    });

    await check('open a tab (site prompt: allow for session)', async () => {
      const r = await callWithPrompt(driver, mcp, 'tab_open', { url: `${site}/` }, 'session');
      assert(!r.isError && /Loaded/.test(r.text), r.text);
    });

    let snapshot = '';
    const ref = (pattern) => {
      const line = snapshot.split('\n').find((l) => pattern.test(l));
      const m = /\[ref=(e\d+)\]/.exec(line ?? '');
      if (!m) throw new Error(`no ref for ${pattern}`);
      return m[1];
    };

    await check('read_page returns an outline with refs', async () => {
      const r = await mcp.call('read_page');
      snapshot = r.text;
      assert(/heading "Smoke fixture" \[ref=e\d+\] \[level=1\]/.test(snapshot), snapshot.slice(0, 800));
      assert(/textbox "Name" \[ref=e\d+\]/.test(snapshot), 'missing Name textbox');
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

    await check('type_text replaces the value and fires input events', async () => {
      const r = await mcp.call('type_text', { ref: ref(/textbox "Name"/), text: 'Ada Lovelace' });
      assert(/Value is now "Ada Lovelace"/.test(r.text), r.text);
      assert(/Typing 12/.test(r.text), `page script did not see input events: ${r.text}`);
    });

    await check('type_text refuses password fields', async () => {
      const r = await mcp.call('type_text', { ref: ref(/textbox "Password"/), text: 'secret' });
      assert(r.isError && /password/i.test(r.text), r.text);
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
      const r = await mcp.call('get_text', { links: true });
      assert(/# Smoke fixture/.test(r.text) && /- Alpha/.test(r.text) && /\[Second page\]\(\/second\)/.test(r.text), r.text.slice(0, 600));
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
      assert((tabs.text.match(/\[\d+\]/g) ?? []).length === 2 && /\* \[\d+\] Third/.test(tabs.text), tabs.text);
      const closed = await mcp.call('tab_close');
      assert(/Closed tab/.test(closed.text), closed.text);
    });

    if (SHOTS && driver.screenshot) {
      await check('capture UI screenshots', async () => {
        fs.mkdirSync(SHOTS, { recursive: true });
        await mcp.call('navigate', { url: `${site}/` });
        await mcp.call('read_page', { filter: 'interactive' });
        const pageShot = await mcp.call('screenshot', { format: 'png' });
        fs.writeFileSync(path.join(SHOTS, 'agent-tab.png'), Buffer.from(pageShot.image.data, 'base64'));
        await mcp.call('find', { query: 'Name' });
        const agentPage = await driver.findPage(`${site}/`);
        await driver.screenshot(agentPage, path.join(SHOTS, 'indicator.png'), { width: 1000, height: 560, scale: 1 });
        const popupPage = await driver.openExtensionPage('ui/popup.html');
        await driver.screenshot(popupPage, path.join(SHOTS, 'popup.png'), { width: 348, height: 320 });
        const optionsPage = await driver.openExtensionPage('ui/options.html#welcome');
        await driver.eval(optionsPage, `(document.getElementById('welcome').hidden = false, true)`);
        await driver.screenshot(optionsPage, path.join(SHOTS, 'options.png'), { width: 900, height: 1500, scale: 1 });
        return SHOTS;
      });
    }

    await check('redirect to a new origin asks again; denial is reported', async () => {
      const r = await callWithPrompt(driver, mcp, 'navigate', { url: `${site}/redirect` }, 'deny');
      assert(r.isError && /denied access to http:\/\/localhost/.test(r.text), r.text);
      const read = await mcp.call('get_text');
      assert(read.isError && /denied/.test(read.text), `content should stay blocked: ${read.text}`);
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

    await check('pause blocks tools until resumed', async () => {
      const page = await driver.openExtensionPage('ui/popup.html');
      const send = (msg) => driver.eval(page, `(globalThis.browser ?? chrome).runtime.sendMessage(${JSON.stringify(msg)})`);
      await send({ type: 'set_paused', paused: true });
      const r = await mcp.call('read_page');
      assert(r.isError && /paused/.test(r.text), r.text);
      await send({ type: 'set_paused', paused: false });
      const ok = await mcp.call('read_page', { filter: 'interactive' });
      assert(!ok.isError, ok.text);
    });

    if (EXTRA_URL) {
      await check(`real page: ${EXTRA_URL}`, async () => {
        const t0 = Date.now();
        const open = await callWithPrompt(driver, mcp, 'navigate', { url: EXTRA_URL }, 'session');
        assert(!open.isError, open.text);
        const t1 = Date.now();
        const outline = await mcp.call('read_page');
        const t2 = Date.now();
        const interactive = await mcp.call('read_page', { filter: 'interactive' });
        const t3 = Date.now();
        const found = await mcp.call('find', { query: 'search' });
        const t4 = Date.now();
        const text = await mcp.call('get_text', { maxChars: 4000 });
        const t5 = Date.now();
        const shot = await mcp.call('screenshot');
        const t6 = Date.now();
        assert(!outline.isError && !text.isError && shot.image, outline.text.slice(0, 300));
        if (SHOTS) {
          fs.writeFileSync(path.join(SHOTS, 'real-read_page.txt'), outline.text);
          fs.writeFileSync(path.join(SHOTS, 'real-interactive.txt'), interactive.text);
          fs.writeFileSync(path.join(SHOTS, 'real-get_text.txt'), text.text);
          fs.writeFileSync(path.join(SHOTS, 'real-find.txt'), found.text);
        }
        return `load ${t1 - t0} ms, read_page ${t2 - t1} ms (${outline.text.length} chars), interactive ${t3 - t2} ms (${interactive.text.length} chars), find ${t4 - t3} ms (${found.text.split('\n').length - 2} hits), get_text ${t5 - t4} ms, screenshot ${t6 - t5} ms`;
      });
    }

    await check('tabs the agent did not open stay out of reach', async () => {
      const r = await mcp.call('read_page', { tabId: 999999 });
      assert(r.isError && /not available/.test(r.text), r.text);
    });
  } finally {
    const failed = results.filter((r) => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} checks passed.`);
    if (failed.length) console.log(`MCP server log:\n${mcp.stderr.split('\n').slice(-20).join('\n')}`);
    await driver.close().catch(() => {});
    await mcp.stop().catch(() => {});
    fixture.close();
    if (!KEEP) fs.rmSync(work, { recursive: true, force: true });
    else console.log(`Kept ${work}`);
    process.exitCode = failed.length ? 1 : 0;
  }
}

main().catch((err) => {
  console.error(`smoke test failed: ${err.stack || err}`);
  process.exit(1);
});
