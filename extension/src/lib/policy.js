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
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[^/:]+:\d+(\/|$)/.test(raw)) {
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
  let p = String(input ?? '').trim().toLowerCase();
  if (!p) return null;
  if (/^https?:\/\//.test(p)) {
    try {
      return new URL(p).origin;
    } catch {
      return null;
    }
  }
  p = p.replace(/\/.*$/, '');
  if (!/^(\*\.)?[a-z0-9.-]+(:\d+)?$/.test(p) && !/^\[::1\](:\d+)?$/.test(p)) return null;
  return p;
}

/**
 * Does `pattern` match `url`? Origins match exactly; bare hosts match the host and its
 * subdomains on any scheme or port; "*.host" matches subdomains only.
 */
export function siteMatches(pattern, url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const p = String(pattern).toLowerCase();
  if (p.includes('://')) return u.origin === p;
  const host = u.hostname.toLowerCase();
  const [patternHost, patternPort] = p.split(/:(?=\d+$)/);
  if (patternPort && u.port !== patternPort) return false;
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
  if (isBuiltinBlocked(url)) return 'builtin-blocked';
  if ((settings.blockedSites ?? []).some((p) => siteMatches(p, url))) return 'blocked';
  if ((settings.allowedSites ?? []).some((p) => siteMatches(p, url))) return 'always';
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
  const origin = originOf(url);
  if (!origin) return 'unsupported';
  if (isBuiltinBlocked(url)) return 'builtin-blocked';
  if ((settings.blockedSites ?? []).some((p) => siteMatches(p, url))) return 'blocked';
  if ((settings.allowedSites ?? []).some((p) => siteMatches(p, url))) return 'allowed';
  if (grants.includes(origin)) return 'allowed';
  if (settings.siteMode === 'all') return 'allowed';
  return 'ask';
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
