import { el, ext, formatCode, send } from './messaging.js';

let tabId = null;
let last = null;
let revision = 0;
let polling = false;
const pendingControls = new Set();
const codeInput = el('code');
const CODE = /^[A-HJKMNP-Z2-9]{8}$/;

const STATUS = {
  connected: { tone: 'ok', chip: 'Connected' },
  connecting: { tone: 'warn', chip: 'Connecting' },
  offline: { tone: 'warn', chip: 'Waiting' },
  starting: { tone: 'warn', chip: 'Starting' },
  unpaired: { tone: 'bad', chip: 'Not paired' },
  error: { tone: 'bad', chip: 'Problem' },
};

const NOTICES = {
  'upgrade-full': () =>
    'Trap in Chrome 0.2 gives paired AI apps every website and every regular tab by default, with no prompts. Sites you block stay off limits.',
  'upgrade-kept': (access) =>
    `Trap in Chrome 0.2 kept your saved settings: agents use only their own tabs and tabs you share${
      access?.siteMode === 'ask' ? ', and ask before each new site' : ''
    }. Full access is now the default for new installs.`,
};

async function currentTabId() {
  const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
  return tab?.id ?? null;
}

function render(s) {
  el('browser-label').textContent = s.label;
  el('browser-label').title = s.label;
  el('version').textContent = `v${s.version}`;
  const st = s.paused ? { tone: 'bad', chip: 'Paused' } : STATUS[s.status] ?? STATUS.starting;
  el('chip').dataset.tone = st.tone;
  if (el('chip-text').textContent !== st.chip) el('chip-text').textContent = st.chip;

  el('pair').hidden = s.paired;
  el('conn').hidden = !s.paired;
  if (s.paired) {
    codeInput.value = '';
    pairError('');
    const title = el('conn-title');
    const detail = el('conn-detail');
    el('retry').hidden = s.status === 'connected' || s.status === 'connecting';
    if (s.status === 'connected') {
      title.textContent = s.sessions.length ? 'Agent sessions' : 'No agents yet';
      detail.textContent = s.sessions.length ? '' : 'Ask your AI app to use the browser.';
    } else if (s.status === 'connecting' || s.status === 'starting') {
      title.textContent = 'Connecting…';
      detail.textContent = `Looking for the server on port ${s.port}.`;
    } else if (s.status === 'error') {
      title.textContent = 'Connection problem';
      detail.textContent = s.message || 'The server did not accept this browser.';
    } else {
      title.textContent = 'Waiting for the MCP server';
      detail.textContent = 'Your AI app starts it when needed. This browser reconnects on its own.';
    }
    renderSessions(s);
  } else if (!codeInput.value && (!last || last.paired || last.message !== s.message)) {
    pairError(s.message);
  }

  el('pending').hidden = s.pending.length === 0;
  if (s.pending.length && s.pending[0].id !== last?.pending[0]?.id) {
    const p = s.pending[0];
    el('pending-text').textContent = `${p.sessionLabel} is waiting for your answer about ${p.display}. Check the request window.`;
  }

  renderNotice(s);
  renderAccess(s);
  renderTab(s.tab, s.paired, s.access);

  const pause = el('pause');
  el('control').hidden = false;
  el('control').dataset.paused = String(s.paused);
  pause.setAttribute('aria-checked', String(!s.paused));
  el('pause-detail').textContent = s.paused ? 'Paused until you turn it back on.' : 'Turn off to pause all agents.';
  last = s;
}

function renderSessions(s) {
  const list = el('sessions');
  list.hidden = s.status !== 'connected' || s.sessions.length === 0;
  // A tab title, access change or other unrelated update should leave the list alone.
  if (last?.paired && JSON.stringify(s.sessions) === JSON.stringify(last.sessions)) return;
  list.replaceChildren(...s.sessions.map((session) => {
    const li = document.createElement('li');
    const who = document.createElement('span');
    who.className = 'who';
    const name = document.createElement('span');
    name.textContent = session.label;
    who.append(name);
    if (session.activity) {
      const now = document.createElement('small');
      now.textContent = session.activity.text;
      now.title = session.activity.text;
      who.append(now);
    }
    const count = document.createElement('span');
    count.textContent = session.tabs === 1 ? '1 own tab' : `${session.tabs} own tabs`;
    li.append(who, count);
    return li;
  }));
}

function renderNotice(s) {
  const text = s.paired && NOTICES[s.notice] ? NOTICES[s.notice](s.access) : null;
  el('notice').hidden = !text;
  if (text) el('notice-text').textContent = text;
}

function renderAccess(s) {
  const section = el('access');
  section.hidden = false;
  const { siteMode, tabScope, blocked } = s.access;
  const full = siteMode === 'all' && tabScope === 'all';
  section.dataset.mode = full ? 'full' : 'restricted';
  const blockedText = blocked ? ` ${blocked === 1 ? '1 blocked site is' : `${blocked} blocked sites are`} off limits.` : '';
  if (full) {
    el('access-title').textContent = 'Full access';
    el('access-detail').textContent = `Paired apps can use all regular tabs and sites without asking.${blockedText}`;
  } else {
    el('access-title').textContent = 'Restricted access';
    const tabs = tabScope === 'all' ? 'Every regular tab' : 'Only tabs agents open and tabs you share';
    const sites = siteMode === 'all' ? 'every website' : 'you approve each new site';
    el('access-detail').textContent = `${tabs} · ${sites}.${blockedText}`;
  }
  el('access-risk').textContent =
    tabScope === 'all' || siteMode === 'all'
      ? 'This includes signed-in pages like email and banking. Block sensitive sites in Settings.'
      : '';
}

function renderTab(tab, paired, access) {
  const section = el('tab');
  if (!tab || !tab.web || !paired) {
    section.hidden = true;
    return;
  }
  section.hidden = false;
  el('site-name').textContent = tab.display;
  el('site-name').title = tab.origin;
  section.querySelector('.site-icon').textContent = (tab.display || '?').replace(/^https?:\/\//, '')[0] || '?';
  const owner = el('tab-owner');
  const share = el('share');
  const allTabs = access.tabScope === 'all';
  el('site-rule').hidden = tab.private;
  share.hidden = false;
  if (tab.private || !tab.regular) {
    owner.textContent = tab.private ? 'Private window · unavailable to agents' : 'Only regular tabs can be shared.';
    share.hidden = true;
  } else if (tab.owner) {
    owner.textContent = `Opened by ${tab.owner}`;
    share.textContent = allTabs ? 'Return tab to regular access' : 'Take this tab back from the agent';
    share.dataset.action = 'release';
  } else if (allTabs) {
    owner.textContent = tab.site === 'ask' ? 'Your tab · agents must ask first' : 'Your tab · agents may use it';
    share.hidden = true;
  } else if (tab.shared) {
    owner.textContent = 'Shared with your AI agents';
    share.textContent = 'Stop sharing this tab';
    share.dataset.action = 'unshare';
  } else {
    owner.textContent = tab.site === 'ask'
      ? 'Not shared. Sharing also allows this site until you restart the browser.'
      : 'Not shared with agents';
    share.textContent = 'Share this tab with agents';
    share.dataset.action = 'share';
  }
  const blocked = tab.site === 'blocked' || tab.site === 'builtin-blocked';
  if (blocked) {
    owner.textContent = 'Blocked · agents cannot use this site';
    if (share.dataset.action === 'share') share.hidden = true;
  }
  const working = el('working');
  working.hidden = !tab.activity;
  if (tab.activity) {
    working.dataset.busy = String(tab.activity.busy);
    el('working-text').textContent = `${tab.activity.client} · ${tab.activity.text}`;
  }
  const select = el('site-access');
  const askOption = select.querySelector('option[value="ask"]');
  const defaultLabel = access.siteMode === 'all' ? 'Allowed (all websites)' : 'Ask first';
  if (askOption.textContent !== defaultLabel) askOption.textContent = defaultLabel;
  const sessionOption = select.querySelector('option[value="session"]');
  sessionOption.hidden = access.siteMode === 'all' && tab.site !== 'session';
  if (tab.site === 'builtin-blocked') owner.textContent = 'Browsers do not allow extensions on this page.';
  if (!pendingControls.has(select)) showSiteChoice(select, tab.site);
}

function siteChoice(site) {
  return site === 'all' ? 'ask' : site === 'builtin-blocked' ? 'blocked' : site;
}

function showSiteChoice(select, site) {
  const value = siteChoice(site);
  if (select.value !== value) select.value = value;
  select.disabled = site === 'builtin-blocked';
}

// A poll started before a click must never overwrite the result of that click.
async function refresh() {
  const request = ++revision;
  polling = true;
  try {
    tabId ??= await currentTabId();
    const state = await send('get_state', { tabId });
    if (request !== revision) return;
    const recovered = Boolean(el('status-error').textContent);
    if (recovered) el('status-error').textContent = '';
    if (recovered || JSON.stringify(state) !== JSON.stringify(last)) render(state);
  } catch (err) {
    if (request !== revision) return;
    el('chip').dataset.tone = 'bad';
    if (el('chip-text').textContent !== 'Error') el('chip-text').textContent = 'Error';
    if (el('status-error').textContent !== err.message) el('status-error').textContent = err.message;
  } finally {
    if (request === revision) polling = false;
  }
}

function pairError(message = '', invalid = false) {
  if (el('pair-error').textContent !== message) el('pair-error').textContent = message;
  codeInput.setAttribute('aria-invalid', String(invalid));
}

codeInput.addEventListener('input', () => {
  // Preserve the caret when correcting a character in the middle of the code.
  const before = codeInput.value.slice(0, codeInput.selectionStart);
  const formatted = formatCode(codeInput.value);
  if (formatted !== codeInput.value) {
    codeInput.value = formatted;
    const caret = formatCode(before).length;
    codeInput.setSelectionRange(caret, caret);
  }
  pairError('');
});

codeInput.addEventListener('paste', (event) => {
  if (!event.clipboardData || codeInput.readOnly) return;
  const text = event.clipboardData.getData('text/plain').trim();
  // Let the browser insert a short fragment if it fits without truncation.
  const selected = codeInput.selectionEnd - codeInput.selectionStart;
  if (/^[a-z0-9-]{1,7}$/i.test(text) && codeInput.value.length - selected + text.length <= codeInput.maxLength) return;
  event.preventDefault();
  const codes = text.match(/\b[a-z0-9]{4}\s*[-‐‑‒–—−]\s*[a-z0-9]{4}\b/gi) ?? [];
  const candidate = codes.length === 1 ? codes[0] : /^[a-z0-9]{4}\s*[a-z0-9]{4}$/i.test(text) ? text : '';
  const code = candidate.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!CODE.test(code)) {
    // Do not leave an earlier valid code ready to submit after a failed paste.
    codeInput.value = '';
    pairError('Paste one pairing code, like ABCD-2345.', true);
    return;
  }
  codeInput.value = formatCode(code);
  pairError('');
});

el('pair-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (codeInput.readOnly) return;
  const code = codeInput.value.toUpperCase().replace('-', '');
  if (!CODE.test(code)) {
    pairError('Enter 8 characters like ABCD-2345. Codes never use I, L, O, 0 or 1.', true);
    codeInput.focus();
    return;
  }
  ++revision;
  pairError('');
  codeInput.readOnly = true;
  const button = el('pair-button');
  button.disabled = true;
  button.textContent = 'Pairing…';
  try {
    await send('pair', { code });
    codeInput.value = '';
  } catch (err) {
    pairError(err.message);
  } finally {
    await refresh();
    codeInput.readOnly = false;
    button.disabled = false;
    button.textContent = 'Pair';
    if (document.activeElement === document.body || document.activeElement === codeInput) {
      if (last?.paired) el('pause').focus();
      else codeInput.select();
    }
  }
});

// Disable just the pending control so Pause is available even during a reconnect.
async function act(control, type, args) {
  if (control.disabled) return;
  ++revision;
  const focused = document.activeElement === control;
  pendingControls.add(control);
  control.disabled = true;
  el('action-error').textContent = '';
  try {
    const result = await send(type, args);
    if (type === 'set_site' && result && result.origin === last.tab?.origin && siteChoice(result.site) !== args.status) {
      el('action-error').textContent = 'Another rule applies to this site. Review Access in Settings.';
    }
  } catch (err) {
    el('action-error').textContent = err.message;
  } finally {
    await refresh();
    pendingControls.delete(control);
    control.disabled = false;
    // Restore the actual policy even when a failed save left get_state unchanged.
    if (type === 'set_site' && last?.tab?.web) showSiteChoice(control, last.tab.site);
    if (focused && document.activeElement === document.body) control.focus();
  }
}

el('retry').addEventListener('click', () => act(el('retry'), 'reconnect', { tabId }));

el('pause').addEventListener('click', () => act(el('pause'), 'set_paused', { paused: !last.paused }));

el('share').addEventListener('click', () => {
  const action = el('share').dataset.action;
  if (action === 'release') return act(el('share'), 'release_tab', { tabId });
  return act(el('share'), 'share_tab', { tabId, share: action === 'share', origin: last.tab.origin });
});

el('site-access').addEventListener('change', (event) => {
  if (!last?.tab) return;
  return act(event.target, 'set_site', { tabId, url: last.tab.url, status: event.target.value });
});

el('open-settings').addEventListener('click', (event) => {
  event.preventDefault();
  ext.runtime.openOptionsPage();
  window.close();
});

function openAccessSettings(event) {
  event?.preventDefault();
  ext.tabs.create({ url: ext.runtime.getURL('ui/options.html#access') });
  window.close();
}

el('access-change').addEventListener('click', openAccessSettings);
el('notice-settings').addEventListener('click', async (event) => {
  await send('notice_dismiss').catch(() => {});
  openAccessSettings(event);
});
el('notice-dismiss').addEventListener('click', () => act(el('notice-dismiss'), 'notice_dismiss'));

await refresh();
setInterval(() => {
  if (!polling && !codeInput.readOnly && !pendingControls.size) return refresh();
}, 1200);
if (!last?.paired) codeInput.focus();
