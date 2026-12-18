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
