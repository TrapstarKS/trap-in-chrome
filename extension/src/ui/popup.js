import { el, ext, formatCode, send } from './messaging.js';

let tabId = null;
let last = null;
let busy = false;

const STATUS = {
  connected: { tone: 'ok', chip: 'Connected' },
  connecting: { tone: 'warn', chip: 'Connecting' },
  offline: { tone: 'warn', chip: 'Waiting' },
  starting: { tone: 'warn', chip: 'Starting' },
  unpaired: { tone: 'bad', chip: 'Not paired' },
  error: { tone: 'bad', chip: 'Problem' },
};

async function currentTabId() {
  const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
  return tab?.id ?? null;
}

function render(s) {
  last = s;
  el('browser-label').textContent = s.label;
  el('version').textContent = `v${s.version}`;
  const st = s.paused ? { tone: 'bad', chip: 'Paused' } : STATUS[s.status] ?? STATUS.starting;
  el('chip').dataset.tone = st.tone;
  el('chip-text').textContent = st.chip;

  el('pair').hidden = s.paired;
  el('conn').hidden = !s.paired;
  if (!s.paired && s.message) el('pair-error').textContent = s.message;

  if (s.paired) {
    const title = el('conn-title');
    const detail = el('conn-detail');
    el('retry').hidden = s.status === 'connected' || s.status === 'connecting';
    if (s.status === 'connected') {
      title.textContent = s.sessions.length ? 'Connected' : 'Connected, no agents yet';
      detail.textContent = s.sessions.length
        ? 'These AI sessions can use the tabs they open and tabs you share.'
        : 'Ask your AI app to use the browser.';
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
    const list = el('sessions');
    list.replaceChildren(
      ...s.sessions.map((session) => {
        const li = document.createElement('li');
        const name = document.createElement('span');
        name.textContent = session.label;
        const count = document.createElement('span');
        count.textContent = session.tabs === 1 ? '1 tab' : `${session.tabs} tabs`;
        li.append(name, count);
        return li;
      }),
    );
    list.hidden = s.status !== 'connected' || s.sessions.length === 0;
  }

  el('pending').hidden = s.pending.length === 0;
  if (s.pending.length) {
    const p = s.pending[0];
    el('pending-text').textContent = `${p.sessionLabel} is waiting for your answer about ${p.display}. Check the request window.`;
  }

  renderTab(s.tab, s.paired);

  const pause = el('pause');
  pause.setAttribute('aria-checked', String(!s.paused));
  el('pause-detail').textContent = s.paused ? 'Paused. Agents cannot act until you turn this back on.' : 'On. Turn off to stop all agents at once.';
}

function renderTab(tab, paired) {
  const section = el('tab');
  if (!tab || !tab.web || !paired) {
    section.hidden = true;
    return;
  }
  section.hidden = false;
  el('site-name').textContent = tab.display;
  section.querySelector('.site-icon').textContent = (tab.display || '?').replace(/^https?:\/\//, '')[0] || '?';
  const owner = el('tab-owner');
  const share = el('share');
  if (tab.owner) {
    owner.textContent = `Opened by ${tab.owner}`;
    share.textContent = 'Take this tab back from the agent';
    share.dataset.action = 'release';
  } else if (tab.shared) {
    owner.textContent = 'Shared with your AI agents';
    share.textContent = 'Stop sharing this tab';
    share.dataset.action = 'unshare';
  } else {
    owner.textContent = 'Not shared with agents';
    share.textContent = 'Share this tab with agents';
    share.dataset.action = 'share';
  }
  share.disabled = tab.site === 'blocked' || tab.site === 'builtin-blocked';
  const select = el('site-access');
  const sessionOption = select.querySelector('option[value="session"]');
  sessionOption.hidden = tab.site !== 'session';
  if (tab.site === 'builtin-blocked') {
    select.disabled = true;
    owner.textContent = 'Browsers do not allow extensions on this page.';
  } else {
    select.disabled = false;
    select.value = tab.site === 'all' ? 'ask' : tab.site;
  }
}

async function refresh() {
  if (busy) return;
  try {
    render(await send('get_state', { tabId }));
  } catch (err) {
    el('chip-text').textContent = 'Error';
    el('pair-error').textContent = err.message;
  }
}

el('code').addEventListener('input', (event) => {
  const input = event.target;
  input.value = formatCode(input.value);
  el('pair-error').textContent = '';
});

el('pair-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const code = el('code').value.replace(/[^A-Z0-9]/gi, '');
  if (code.length !== 8) {
    el('pair-error').textContent = 'The code has 8 letters and digits, like ABCD-2345.';
    return;
  }
  busy = true;
  const button = el('pair-button');
  button.disabled = true;
  button.textContent = 'Pairing…';
  try {
    await send('pair', { code });
    el('code').value = '';
    el('pair-error').textContent = '';
  } catch (err) {
    el('pair-error').textContent = err.message;
  } finally {
    busy = false;
    button.disabled = false;
    button.textContent = 'Pair';
    refresh();
  }
});

el('retry').addEventListener('click', async () => {
  el('retry').disabled = true;
  try {
    render(await send('reconnect', { tabId }));
  } finally {
    el('retry').disabled = false;
  }
});

el('pause').addEventListener('click', async () => {
  const paused = el('pause').getAttribute('aria-checked') === 'true';
  await send('set_paused', { paused });
  refresh();
});

el('share').addEventListener('click', async () => {
  const actionName = el('share').dataset.action;
  try {
    if (actionName === 'release') await send('release_tab', { tabId });
    else await send('share_tab', { tabId, share: actionName === 'share' });
  } catch (err) {
    el('tab-owner').textContent = err.message;
  }
  refresh();
});

el('site-access').addEventListener('change', async (event) => {
  if (!last?.tab) return;
  try {
    await send('set_site', { tabId, url: last.tab.url, status: event.target.value });
  } catch (err) {
    el('tab-owner').textContent = err.message;
  }
  refresh();
});

el('open-settings').addEventListener('click', (event) => {
  event.preventDefault();
  ext.runtime.openOptionsPage();
  window.close();
});

tabId = await currentTabId();
await refresh();
setInterval(refresh, 1200);
el('code').focus();
