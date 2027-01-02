/** Pure helpers for URL and site-access policy. Shared by the background and tests. */

export class PolicyError extends Error {}

/** Sites where browsers forbid extensions from scripting, or that manage extensions. */
export const BUILTIN_BLOCKED = [
  'chromewebstore.google.com',
  'chrome.google.com',
  'addons.mozilla.org',
  'addons.opera.com',
  'microsoftedge.microsoft.com',
  'accounts-static.cdn.mozilla.net',
];

const LOCAL_HOST = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])(:\d+)?$/i;

/**
 * Turns user or agent input into an absolute http(s) URL.
 * "example.com" -> https://example.com/, "localhost:3000" -> http://localhost:3000/.
 */
export function normalizeUrl(input) {
  const raw = String(input ?? '').trim();
  if (!raw) throw new PolicyError('URL is empty.');
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[^/:]+:\d+([/?#]|$)/.test(raw)) {
    let url;
    try {
      url = new URL(raw);
    } catch {
      throw new PolicyError(`"${raw}" is not a valid URL.`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new PolicyError(`Only http and https pages are supported, not ${url.protocol.replace(':', '')}: URLs.`);
    }
    return url.href;
  }
  if (raw.startsWith('//')) return normalizeUrl(`https:${raw}`);
  const hostPart = raw.split(/[/?#]/)[0];
  const scheme = LOCAL_HOST.test(hostPart) ? 'http' : 'https';
  let url;
  try {
    url = new URL(`${scheme}://${raw}`);
  } catch {
    throw new PolicyError(`"${raw}" is not a valid URL.`);
  }
  if (!url.hostname.includes('.') && !LOCAL_HOST.test(url.host)) {
    throw new PolicyError(`"${raw}" does not look like a web address. Use a full URL such as https://example.com.`);
  }
  return url.href;
}

export function isWebUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function originOf(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.origin;
  } catch {
    return null;
  }
}

/**
 * Normalizes a user-entered site pattern: "example.com", "*.example.com",
 * "https://example.com" or "http://localhost:3000". Returns null if invalid.
 */
export function normalizeSitePattern(input) {
  const raw = String(input ?? '').trim();
  if (!raw || /[\u0000-\u001f\\]/.test(raw)) return null;
  const explicit = /^https?:\/\//i.test(raw);
  const wildcard = raw.startsWith('*.');
  const target = wildcard ? raw.slice(2) : raw;
  if (wildcard && /^https?:\/\//i.test(target)) return null;
  const authority = target.replace(/^https?:\/\//i, '').split(/[/?#]/, 1)[0];
  if (!authority || /[@*%\s]/.test(authority) || authority.endsWith(':')) return null;
  try {
    const url = new URL(explicit ? raw : 'https://' + target);
    const host = url.hostname.replace(/\.$/, '');
    if (!host || host.includes('*') || host.split('.').some((label) => !label)) return null;
    if (explicit) return url.origin;
    if (wildcard && (host.startsWith('[') || /^\d+(\.\d+){3}$/.test(host))) return null;
    // URL.port drops the default port. A bare rule for example.com:443 must
    // remain port-specific instead of granting or blocking every port.
    const port = /:(\d+)$/.exec(authority)?.[1];
    return (wildcard ? '*.' : '') + host + (port ? ':' + Number(port) : '');
  } catch {
    return null;
  }
}

/**
 * Does `pattern` match `url`? Origins match exactly; bare hosts match the host and its
 * subdomains on any scheme or port; "*.host" matches subdomains only.
 */
export function siteMatches(pattern, url) {
  let u;
  try {
    u = url instanceof URL ? url : new URL(url);
  } catch {
    return false;
  }
  const p = String(pattern).toLowerCase();
  if (p.includes('://')) return u.origin === p;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  const [rawHost, patternPort] = p.split(/:(?=\d+$)/);
  const patternHost = rawHost.replace(/\.$/, '');
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  if (patternPort && port !== patternPort) return false;
  if (patternHost.startsWith('*.')) return host.endsWith(patternHost.slice(1));
  return host === patternHost || host.endsWith(`.${patternHost}`);
}

export function isBuiltinBlocked(url) {
  return BUILTIN_BLOCKED.some((host) => siteMatches(host, url));
}

/**
 * Detailed status of a URL for display: 'always' | 'session' | 'all' | 'ask' | 'blocked' |
 * 'builtin-blocked' | 'unsupported'.
 */
export function siteStatus(url, settings, grants = []) {
  const origin = originOf(url);
  if (!origin) return 'unsupported';
  const site = new URL(origin);
  if (isBuiltinBlocked(site)) return 'builtin-blocked';
  if ((settings.blockedSites ?? []).some((p) => siteMatches(p, site))) return 'blocked';
  if ((settings.allowedSites ?? []).some((p) => siteMatches(p, site))) return 'always';
  if (grants.includes(origin)) return 'session';
  if (settings.siteMode === 'all') return 'all';
  return 'ask';
}

/**
 * Decides access to a URL. `settings` = { siteMode: 'ask'|'all', allowedSites, blockedSites },
 * `grants` = origins allowed for the current browser session.
 * Returns 'allowed' | 'blocked' | 'builtin-blocked' | 'ask' | 'unsupported'.
 */
export function siteDecision(url, settings, grants = []) {
  const status = siteStatus(url, settings, grants);
  return ['always', 'session', 'all'].includes(status) ? 'allowed' : status;
}

// ---------------------------------------------------------------------------
// Access settings.

/** Version of the stored settings shape. 1 = release 0.1.x, 2 = adds tabScope. */
export const SETTINGS_VERSION = 2;

/**
 * Defaults for a new install. After pairing, agents may use every ordinary http(s) site
 * (siteMode 'all') in every regular tab (tabScope 'all'). Blocked sites always win.
 */
export const DEFAULT_ACCESS = Object.freeze({ siteMode: 'all', tabScope: 'all' });

/**
 * Brings stored settings to the current shape without widening access the user saved.
 * Release 0.1 always wrote siteMode when any setting was saved, so a stored 0.1 settings
 * object is treated as an explicit choice: its site mode is kept and tab access stays
 * limited to agent and shared tabs, as it was in 0.1. Installs that never saved settings
 * get the new defaults.
 * Returns { settings, migrated } where `migrated` is true when the stored shape changed.
 */
export function migrateSettings(stored, defaults) {
  if (!stored || typeof stored !== 'object') return { settings: { ...defaults }, migrated: false };
  if (Number(stored.settingsVersion) >= SETTINGS_VERSION) return { settings: { ...defaults, ...stored }, migrated: false };
  const keptRestricted = 'siteMode' in stored;
  const settings = {
    ...defaults,
    ...stored,
    siteMode: keptRestricted ? (stored.siteMode === 'all' ? 'all' : 'ask') : defaults.siteMode,
    tabScope: keptRestricted ? 'agent' : defaults.tabScope,
    settingsVersion: SETTINGS_VERSION,
  };
  return { settings, migrated: true, keptRestricted };
}

/** True when settings give agents every site and every regular tab. */
export function isFullAccess(settings) {
  return settings?.siteMode === 'all' && settings?.tabScope === 'all';
}

/**
 * Can an agent use a tab it did not open, under tabScope 'all'? Only tabs in normal
 * browser windows that are not private (incognito). Popup, app and devtools windows are out.
 * `win` is the tab's window ({ type, incognito }), or null if unknown.
 */
export function isRegularTab(tab, win) {
  if (!tab || tab.incognito) return false;
  if (!win || win.incognito) return false;
  return (win.type ?? 'normal') === 'normal';
}

/** Short, human-readable description of what a tool is doing, for the page indicator. */
export function activityText(tool, args = {}) {
  const host = (u) => {
    try {
      return displayOrigin(new URL(u).origin);
    } catch {
      return String(u ?? '').slice(0, 60);
    }
  };
  const q = (s, max = 40) => {
    const t = String(s ?? '').replace(/\s+/g, ' ').trim();
    return t.length > max ? `${t.slice(0, max - 1)}…` : t;
  };
  switch (tool) {
    case 'tab_open':
      return args.url ? `Opening ${host(args.url)}` : 'Opening a tab';
    case 'navigate':
      if (args.action === 'back') return 'Going back';
      if (args.action === 'forward') return 'Going forward';
      if (args.action === 'reload') return 'Reloading the page';
      return `Loading ${host(args.url)}`;
    case 'get_text':
      return args.grep ? `Searching the text for “${q(args.grep, 30)}”` : 'Reading the text';
    case 'tab_select':
      return 'Switching to this tab';
    case 'read_page':
      return 'Reading the page';
    case 'extract_links':
      return 'Reading links';
    case 'find':
      return args.query ? `Looking for “${q(args.query)}”` : 'Looking for elements';
    case 'click':
      return 'Clicking';
    case 'hover':
      return 'Pointing';
    case 'type_text':
      return 'Typing';
    case 'fill_form':
      return Array.isArray(args.fields) && args.fields.length > 1 ? `Filling ${args.fields.length} fields` : 'Filling a field';
    case 'upload_file':
      return 'Adding files';
    case 'press_key':
      return `Pressing ${q(args.keys, 24)}`;
    case 'scroll':
      return args.direction ? `Scrolling ${args.direction}` : 'Scrolling';
    case 'wait_for':
      if (args.text) return `Waiting for “${q(args.text)}”`;
      return 'Waiting for the page';
    case 'screenshot':
      return 'Taking a screenshot';
    case 'extract_table':
      return args.pages?.next ? 'Reading a table, page by page' : 'Reading a table';
    default:
      return 'Working';
  }
}

/** Human-friendly origin: drops the default scheme and shows punycode hosts as Unicode-safe text. */
export function displayOrigin(origin) {
  try {
    const u = new URL(origin);
    return u.protocol === 'https:' ? u.host : `${u.protocol}//${u.host}`;
  } catch {
    return String(origin);
  }
}

/**
 * Short, stable suffix that tells sessions with the same app name apart ("Claude Code · k3f9").
 * The server computes the same value (server/src/client-name.js).
 */
export function shortSessionId(id) {
  let h = 0x811c9dc5;
  const s = String(id ?? '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36).padStart(4, '0').slice(-4);
}

export function cleanLabel(value, max = 48) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

/** Detects browser name and platform from a user agent string (and optional brands). */
export function detectBrowser(userAgent, brands = []) {
  const ua = String(userAgent ?? '');
  const brandNames = brands.map((b) => b.brand ?? b);
  let name = 'Chromium';
  let version = '';
  const pick = (re) => (ua.match(re) || [])[1] || '';
  if (/Firefox\//.test(ua)) {
    name = 'Firefox';
    version = pick(/Firefox\/([\d.]+)/);
  } else if (brandNames.some((b) => /Opera GX/i.test(b))) {
    name = 'Opera GX';
    version = pick(/OPR\/([\d.]+)/);
  } else if (/OPR\//.test(ua)) {
    name = 'Opera';
    version = pick(/OPR\/([\d.]+)/);
  } else if (/Edg\//.test(ua)) {
    name = 'Edge';
    version = pick(/Edg\/([\d.]+)/);
  } else if (brandNames.some((b) => /Brave/i.test(b))) {
    name = 'Brave';
    version = pick(/Chrome\/([\d.]+)/);
  } else if (/Chrome\//.test(ua)) {
    name = brandNames.some((b) => /Google Chrome/i.test(b)) || !brandNames.length ? 'Chrome' : 'Chromium';
    version = pick(/Chrome\/([\d.]+)/);
  }
  let platform = 'Unknown OS';
  if (/Windows/.test(ua)) platform = 'Windows';
  else if (/Mac OS X|Macintosh/.test(ua)) platform = 'macOS';
  else if (/CrOS/.test(ua)) platform = 'ChromeOS';
  else if (/Android/.test(ua)) platform = 'Android';
  else if (/Linux/.test(ua)) platform = 'Linux';
  return { name, version, platform };
}
