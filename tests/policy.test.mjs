import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectBrowser,
  displayOrigin,
  isWebUrl,
  normalizeSitePattern,
  normalizeUrl,
  originOf,
  siteDecision,
  siteMatches,
  siteStatus,
} from '../extension/src/lib/policy.js';

test('normalizeUrl accepts web addresses and rejects other schemes', () => {
  assert.equal(normalizeUrl('example.com'), 'https://example.com/');
  assert.equal(normalizeUrl('example.com/a?b=1#c'), 'https://example.com/a?b=1#c');
  assert.equal(normalizeUrl('localhost:3000'), 'http://localhost:3000/');
  assert.equal(normalizeUrl('localhost:3000?view=all'), 'http://localhost:3000/?view=all');
  assert.equal(normalizeUrl('example.com:8443#section'), 'https://example.com:8443/#section');
  assert.equal(normalizeUrl('127.0.0.1:8080/x'), 'http://127.0.0.1:8080/x');
  assert.equal(normalizeUrl('http://example.com'), 'http://example.com/');
  assert.equal(normalizeUrl('//cdn.example.com/x'), 'https://cdn.example.com/x');
  for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'chrome://settings', 'data:text/html,hi', 'about:config', 'ftp://x.com', 'view-source:https://a.com']) {
    assert.throws(() => normalizeUrl(bad), /Only http and https|not a valid URL/, bad);
  }
  assert.throws(() => normalizeUrl(''), /empty/);
  assert.throws(() => normalizeUrl('hello'), /does not look like a web address/);
});

test('origins and web URL checks', () => {
  assert.equal(originOf('https://a.example.com:8443/x'), 'https://a.example.com:8443');
  assert.equal(originOf('about:blank'), null);
  assert.equal(isWebUrl('http://x.com'), true);
  assert.equal(isWebUrl('chrome://newtab'), false);
  assert.equal(displayOrigin('https://example.com'), 'example.com');
  assert.equal(displayOrigin('http://localhost:3000'), 'http://localhost:3000');
});

test('site patterns', () => {
  assert.equal(normalizeSitePattern(' Example.COM/path '), 'example.com');
  assert.equal(normalizeSitePattern('https://Example.com/path'), 'https://example.com');
  assert.equal(normalizeSitePattern('*.bank.example'), '*.bank.example');
  assert.equal(normalizeSitePattern('localhost:3000'), 'localhost:3000');
  assert.equal(normalizeSitePattern('bad pattern!'), null);
  assert.equal(siteMatches('example.com', 'https://example.com/x'), true);
  assert.equal(siteMatches('example.com', 'http://sub.example.com/'), true);
  assert.equal(siteMatches('example.com', 'https://notexample.com/'), false);
  assert.equal(siteMatches('*.example.com', 'https://example.com/'), false);
  assert.equal(siteMatches('*.example.com', 'https://a.example.com/'), true);
  assert.equal(siteMatches('https://example.com', 'http://example.com/'), false);
  assert.equal(siteMatches('localhost:3000', 'http://localhost:3000/app'), true);
  assert.equal(siteMatches('localhost:3000', 'http://localhost:4000/app'), false);
});

test('site rules preserve default ports and normalize international hostnames', () => {
  assert.equal(normalizeSitePattern('BÜCHER.example:00443/docs'), 'xn--bcher-kva.example:443');
  assert.equal(normalizeSitePattern('*.BÜCHER.example'), '*.xn--bcher-kva.example');
  assert.equal(normalizeSitePattern('https://bücher.example:443/docs'), 'https://xn--bcher-kva.example');
  assert.equal(normalizeSitePattern('[::1]:8080'), '[::1]:8080');
  assert.equal(siteMatches('[::1]:80', 'http://[::1]/'), true);
  assert.equal(siteMatches('example.com:80', 'http://example.com/'), true);
  assert.equal(siteMatches('example.com:443', 'http://example.com/'), false);
  assert.equal(siteMatches('example.com:443', 'https://example.com/'), true);
  assert.equal(siteMatches('example.com:443', 'https://example.com:8443/'), false);
  assert.equal(siteMatches('example.com.:443', 'https://sub.example.com/'), true);
  const settings = { siteMode: 'all', blockedSites: ['example.org:443'] };
  assert.equal(siteDecision('https://sub.example.org./', settings), 'blocked');
  assert.equal(siteDecision('https://chromewebstore.google.com./', settings), 'builtin-blocked');
  for (const invalid of ['*.', 'a..example', '*.foo.*', '*.https://example.com', 'https://*.example.com', 'https://user@host.example', 'host:99999', 'file:///a', 'example.org:']) {
    assert.equal(normalizeSitePattern(invalid), null, invalid);
  }
});

test('site decisions honor blocks, allows, grants and mode', () => {
  const base = { siteMode: 'ask', allowedSites: ['docs.example.com'], blockedSites: ['bank.example'] };
  assert.equal(siteDecision('https://docs.example.com/a', base), 'allowed');
  assert.equal(siteDecision('https://my.bank.example/', base), 'blocked');
  assert.equal(siteDecision('https://other.example/', base), 'ask');
  assert.equal(siteDecision('https://other.example/', base, ['https://other.example']), 'allowed');
  assert.equal(siteDecision('https://other.example/', { ...base, siteMode: 'all' }), 'allowed');
  assert.equal(siteDecision('https://my.bank.example/', { ...base, siteMode: 'all' }), 'blocked', 'blocks win over allow-all');
  assert.equal(siteDecision('https://chromewebstore.google.com/detail/x', { ...base, siteMode: 'all' }), 'builtin-blocked');
  assert.equal(siteDecision('https://addons.mozilla.org/', base), 'builtin-blocked');
  assert.equal(siteDecision('file:///tmp/x.html', base), 'unsupported');
  assert.equal(siteStatus('https://other.example/', base, ['https://other.example']), 'session');
  assert.equal(siteStatus('https://docs.example.com/', base), 'always');
});

test('browser detection', () => {
  const chrome = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';
  assert.deepEqual(detectBrowser(chrome, [{ brand: 'Google Chrome' }]), { name: 'Chrome', version: '159.0.0.0', platform: 'macOS' });
  const opera = `${chrome} OPR/139.0.0.0`;
  assert.equal(detectBrowser(opera, [{ brand: 'Opera GX' }]).name, 'Opera GX');
  assert.equal(detectBrowser(opera, [{ brand: 'Opera' }]).name, 'Opera');
  const ff = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:162.0) Gecko/20100101 Firefox/162.0';
  assert.deepEqual(detectBrowser(ff), { name: 'Firefox', version: '162.0', platform: 'Windows' });
  const edge = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0';
  assert.deepEqual(detectBrowser(edge, [{ brand: 'Microsoft Edge' }]), { name: 'Edge', version: '159.0.0.0', platform: 'Linux' });
});

test('access helpers: full access, regular tabs and settings migration', async () => {
  const { DEFAULT_ACCESS, isFullAccess, isRegularTab, migrateSettings, SETTINGS_VERSION } = await import('../extension/src/lib/policy.js');
  assert.deepEqual({ ...DEFAULT_ACCESS }, { siteMode: 'all', tabScope: 'all' });
  assert.equal(isFullAccess({ siteMode: 'all', tabScope: 'all' }), true);
  assert.equal(isFullAccess({ siteMode: 'ask', tabScope: 'all' }), false);
  assert.equal(isFullAccess({ siteMode: 'all', tabScope: 'agent' }), false);

  const normal = { type: 'normal', incognito: false };
  assert.equal(isRegularTab({ id: 1, incognito: false }, normal), true);
  assert.equal(isRegularTab({ id: 1, incognito: true }, normal), false, 'private tab');
  assert.equal(isRegularTab({ id: 1 }, { type: 'normal', incognito: true }), false, 'private window');
  assert.equal(isRegularTab({ id: 1 }, { type: 'popup' }), false);
  assert.equal(isRegularTab({ id: 1 }, { type: 'devtools' }), false);
  assert.equal(isRegularTab({ id: 1 }, null), false, 'unknown window');

  const defaults = { port: 1, siteMode: 'all', tabScope: 'all', blockedSites: [], settingsVersion: SETTINGS_VERSION };
  assert.deepEqual(migrateSettings(null, defaults), { settings: defaults, migrated: false });
  const current = migrateSettings({ siteMode: 'ask', tabScope: 'all', settingsVersion: 2 }, defaults);
  assert.equal(current.migrated, false);
  assert.equal(current.settings.siteMode, 'ask');
  const v1 = migrateSettings({ siteMode: 'ask', blockedSites: ['bank.example'] }, defaults);
  assert.equal(v1.migrated, true);
  assert.equal(v1.keptRestricted, true);
  assert.deepEqual([v1.settings.siteMode, v1.settings.tabScope, v1.settings.settingsVersion], ['ask', 'agent', 2]);
  assert.deepEqual(v1.settings.blockedSites, ['bank.example']);
  const v1All = migrateSettings({ siteMode: 'all' }, defaults);
  assert.deepEqual([v1All.settings.siteMode, v1All.settings.tabScope], ['all', 'agent'], 'never widens tab access on upgrade');
  const portOnly = migrateSettings({ port: 19000 }, defaults);
  assert.deepEqual([portOnly.settings.siteMode, portOnly.settings.tabScope, portOnly.settings.port], ['all', 'all', 19000]);
});

test('blocked sites win over full access and grants', () => {
  const full = { siteMode: 'all', tabScope: 'all', allowedSites: ['bank.example'], blockedSites: ['bank.example'] };
  assert.equal(siteDecision('https://bank.example/', full, ['https://bank.example']), 'blocked');
  assert.equal(siteDecision('https://any.example/', { siteMode: 'all', blockedSites: [] }), 'allowed');
  assert.equal(siteDecision('https://chromewebstore.google.com/', full), 'builtin-blocked');
  assert.equal(siteDecision('chrome://settings', full), 'unsupported');
});

test('activity text describes the action without page data', async () => {
  const { activityText } = await import('../extension/src/lib/policy.js');
  assert.equal(activityText('navigate', { url: 'https://example.com/a?b' }), 'Loading example.com');
  assert.equal(activityText('navigate', { action: 'back' }), 'Going back');
  assert.equal(activityText('tab_open', { url: 'http://localhost:3000/' }), 'Opening http://localhost:3000');
  assert.equal(activityText('type_text', { text: 'hunter2' }), 'Typing', 'typed text is never shown');
  assert.equal(activityText('fill_form', { fields: [{}, {}, {}] }), 'Filling 3 fields');
  assert.equal(activityText('screenshot'), 'Taking a screenshot');
  assert.equal(activityText('wait_for', { text: 'x'.repeat(80) }).length <= 55, true);
  assert.equal(activityText('mystery'), 'Working');
  assert.equal(activityText('extract_table', {}), 'Reading a table');
  assert.equal(activityText('extract_links', { query: 'private' }), 'Reading links');
  assert.equal(activityText('extract_table', { pages: { next: 'Next' } }), 'Reading a table, page by page');
  assert.match(activityText('get_text', { grep: 'x'.repeat(80) }), /^Searching the text for “x{1,30}/);
});
