import { isFullAccess, normalizeSitePattern, normalizeUrl, siteMatches, siteStatus } from '../lib/policy.js';
import { el, send } from './messaging.js';

const STATUS = {
  connected: ['ok', 'Connected'],
  connecting: ['warn', 'Connecting'],
  offline: ['warn', 'Waiting for server'],
  starting: ['warn', 'Starting'],
  unpaired: ['bad', 'Not paired'],
  error: ['bad', 'Connection problem'],
};

const SITE_STATUS = {
  blocked: 'is blocked',
  'builtin-blocked': 'is blocked by the browser',
  always: 'is always allowed',
  session: 'is allowed until restart',
  all: 'is allowed by “All websites”',
  ask: 'requires approval',
};

let current;
let savedTimer;
let revision = 0;
let pending = 0;
let writes = Promise.resolve();

// The background applies changes to the last saved settings. Send one at a time,
// and ignore polls that started before a change or while writes are queued.
function change(action, message, error = el('site-error')) {
  revision++;
  pending++;
  writes = writes.then(async () => {
    el('saved').textContent = '';
    el('site-error').textContent = '';
    error.textContent = '';
    try {
      await action();
      el('saved').textContent = message;
      clearTimeout(savedTimer);
      savedTimer = setTimeout(() => (el('saved').textContent = ''), 2200);
    } catch (err) {
      error.textContent = err.message;
    } finally {
      pending--;
      if (!pending) await load();
    }
  });
  return writes;
}

function siteList(list, items, query, origin) {
  const ul = el(list);
  // Full URLs show only applicable rules. Partial names also match rule text.
  const fullUrl = origin && /[/?#]/.test(query);
  const matches = items.filter((pattern) => (!fullUrl && pattern.includes(query)) || (origin && siteMatches(pattern, origin)));
  el(`${list}-count`).textContent = query ? `${matches.length} of ${items.length}` : items.length;
  const empty = items.length ? 'No matching rules' : 'No rules yet';

  // Keep keyboard focus and scroll position when the three-second poll changes nothing.
  if (!matches.length && ul.firstChild?.className === 'empty' && ul.textContent === empty) return;
  if (matches.length && matches.length === ul.children.length && matches.every((p, i) => ul.children[i].dataset.pattern === p)) return;
  const focused = ul.contains(document.activeElement) && document.activeElement.closest('li');
  const focusedIndex = focused && Array.from(ul.children).indexOf(focused);
  if (!matches.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = empty;
    ul.replaceChildren(li);
  } else {
    ul.replaceChildren(...matches.map((pattern) => {
      const li = document.createElement('li');
      li.dataset.pattern = pattern;
      const span = document.createElement('span');
      span.textContent = pattern;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.title = `Remove ${pattern} from ${list} sites`;
      remove.setAttribute('aria-label', remove.title);
      remove.addEventListener('click', () => {
        change(() => send('site_remove', { list, pattern }), 'Rule removed', el(`${list}-error`));
      });
      li.append(span, remove);
      return li;
    }));
  }
  if (focused) {
    const same = matches.indexOf(focused.dataset.pattern);
    const next = ul.children[same >= 0 ? same : Math.min(focusedIndex, matches.length - 1)]?.querySelector('button');
    (next ?? el('site-filter')).focus();
  }
}

// Use the same URL and precedence rules as the background. Only display the
// origin, since a pasted URL can contain credentials or a private query.
function checkSite(query, settings, grants) {
  if (!query || query.startsWith('*.')) return {};
  let url;
  try {
    url = new URL(normalizeUrl(query));
  } catch {
    // A partial domain is still useful as a text filter.
  }
  if (!url || url.hostname.includes('*')) {
    if (/^(?:[a-z0-9+.-]+:|\/\/|\[.*\]:)/.test(query)) {
      return { status: 'unsupported', message: 'Enter a valid HTTP or HTTPS URL to check access.' };
    }
    return {};
  }
  const { origin } = url;
  const status = siteStatus(origin, settings, grants);
  const rules = status === 'blocked' ? settings.blockedSites : status === 'always' ? settings.allowedSites : [];
  const rule = rules.find((pattern) => siteMatches(pattern, origin));
  let message = `${origin} ${SITE_STATUS[status]}${rule && rule !== origin ? ` by “${rule}”` : ''}.`;
  if (settings.tabScope === 'agent' && status !== 'blocked' && status !== 'builtin-blocked') {
    message += ' Agents can use only their own tabs and tabs you share.';
  }
  return { origin, status, message };
}

function renderSites() {
  if (!current) return;
  const { settings, grants } = current;
  const query = el('site-filter').value.trim().toLowerCase();
  const { origin, status = '', message = '' } = checkSite(query, settings, grants);
  const result = el('site-result');
  result.dataset.status = status;
  if (result.textContent !== message) result.textContent = message;

  siteList('allowed', settings.allowedSites, query, origin);
  siteList('blocked', settings.blockedSites, query, origin);
}

async function load() {
  if (pending) return;
  const id = ++revision;
  try {
    const data = await send('settings_get');
    if (id !== revision) return;
    el('load-error').textContent = '';
    current = data;
    render(data);
  } catch (err) {
    if (id === revision) el('load-error').textContent = `Could not refresh settings. ${err.message}`;
  }
}

function render(data) {
  const { settings } = data;
  const [tone, text] = STATUS[data.status] ?? STATUS.starting;
  el('chip').dataset.tone = tone;
  el('chip-text').textContent = text;
  el('version').textContent = `Version ${data.version}`;
  if (document.activeElement !== el('label')) {
    el('label').value = settings.label;
    el('label').placeholder = data.label;
  }
  if (document.activeElement !== el('port') && !el('port-error').textContent) el('port').value = settings.port;
  el('pairing-detail').textContent = data.paired ? 'This browser is paired with the server on this computer.' : 'Not paired. Use the toolbar popup to pair.';
  el('forget').disabled = !data.paired;
  for (const r of document.querySelectorAll('input[name=placement]')) r.checked = r.value === settings.tabPlacement;
  for (const r of document.querySelectorAll('input[name=sitemode]')) r.checked = r.value === settings.siteMode;
  for (const r of document.querySelectorAll('input[name=tabscope]')) r.checked = r.value === settings.tabScope;
  const full = isFullAccess(settings);
  el('access-chip').dataset.tone = full ? 'warn' : 'ok';
  el('access-chip-text').textContent = full ? 'Full access' : 'Restricted';
  el('welcome-restrict').disabled = settings.siteMode === 'ask' && settings.tabScope === 'agent';
  renderSites();
  el('grants').textContent = data.grants.length ? data.grants.join(', ') : 'None';
  el('clear-grants').disabled = data.grants.length === 0;
}

function save(settings) {
  return change(() => send('settings_set', { settings }), 'Settings saved');
}

el('site-filter').addEventListener('input', renderSites);
el('label').addEventListener('change', (e) => save({ label: e.target.value }));
el('port').addEventListener('change', ({ target }) => {
  if (!target.validity.valid) {
    el('port-error').textContent = 'Port not saved. Enter a whole number from 1024 to 65535 or press Escape to reset.';
    target.setAttribute('aria-invalid', 'true');
    return;
  }
  el('port-error').textContent = '';
  target.removeAttribute('aria-invalid');
  save({ port: target.valueAsNumber });
});
el('port').addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !current) return;
  event.target.value = current.settings.port;
  el('port-error').textContent = '';
  event.target.removeAttribute('aria-invalid');
});
for (const r of document.querySelectorAll('input[name=placement]')) r.addEventListener('change', () => save({ tabPlacement: r.value }));
for (const r of document.querySelectorAll('input[name=sitemode]')) r.addEventListener('change', () => save({ siteMode: r.value }));
for (const r of document.querySelectorAll('input[name=tabscope]')) r.addEventListener('change', () => save({ tabScope: r.value }));
el('welcome-restrict').addEventListener('click', () => save({ siteMode: 'ask', tabScope: 'agent' }));

for (const form of document.querySelectorAll('form.add')) {
  const { list } = form.dataset;
  const input = form.querySelector('input');
  const error = el(`${list}-error`);
  input.addEventListener('input', () => {
    input.removeAttribute('aria-invalid');
    error.textContent = '';
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (input.readOnly) return;
    const pattern = normalizeSitePattern(input.value);
    if (!pattern || current?.settings[`${list}Sites`].includes(pattern)) {
      error.textContent = pattern ? `${pattern} is already on this list.` : 'Enter a domain or an HTTP or HTTPS URL.';
      input.setAttribute('aria-invalid', 'true');
      input.focus();
      return;
    }
    input.removeAttribute('aria-invalid');
    input.readOnly = true;
    await change(async () => {
      await send('site_add', { list, pattern });
      input.value = '';
    }, `Added ${pattern} to ${list} sites`, error);
    input.readOnly = false;
  });
}

el('clear-grants').addEventListener('click', () => change(() => send('grants_clear'), 'Temporary access cleared'));
el('forget').addEventListener('click', () => {
  el('forget').disabled = true;
  change(() => send('forget_pairing'), 'Pairing removed');
});

if (location.hash === '#welcome') el('welcome').hidden = false;
await load();
setInterval(load, 3000);
