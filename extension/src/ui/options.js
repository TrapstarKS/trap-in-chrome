import { el, send } from './messaging.js';

const STATUS = {
  connected: ['ok', 'Connected'],
  connecting: ['warn', 'Connecting'],
  offline: ['warn', 'Waiting for server'],
  starting: ['warn', 'Starting'],
  unpaired: ['bad', 'Not paired'],
  error: ['bad', 'Connection problem'],
};

let savedTimer = null;
function saved(text = 'Saved') {
  el('saved').textContent = text;
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => (el('saved').textContent = ''), 1600);
}

function siteList(id, items, list) {
  const ul = el(id);
  if (!items.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'None';
    ul.replaceChildren(li);
    return;
  }
  ul.replaceChildren(
    ...items.map((pattern) => {
      const li = document.createElement('li');
      const span = document.createElement('span');
      span.textContent = pattern;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.title = `Remove ${pattern}`;
      remove.setAttribute('aria-label', `Remove ${pattern}`);
      remove.addEventListener('click', async () => {
        await send('site_remove', { list, pattern });
        saved('Removed');
        load();
      });
      li.append(span, remove);
      return li;
    }),
  );
}

async function load() {
  const data = await send('settings_get');
  const { settings } = data;
  const [tone, text] = STATUS[data.status] ?? STATUS.starting;
  el('chip').dataset.tone = tone;
  el('chip-text').textContent = text;
  el('version').textContent = `Version ${data.version}`;
  if (document.activeElement !== el('label')) {
    el('label').value = settings.label;
    el('label').placeholder = data.label;
  }
  if (document.activeElement !== el('port')) el('port').value = settings.port;
  el('pairing-detail').textContent = data.paired ? 'This browser is paired with the server on this computer.' : 'Not paired. Use the toolbar popup to pair.';
  el('forget').disabled = !data.paired;
  for (const r of document.querySelectorAll('input[name=placement]')) r.checked = r.value === settings.tabPlacement;
  for (const r of document.querySelectorAll('input[name=sitemode]')) r.checked = r.value === settings.siteMode;
  for (const r of document.querySelectorAll('input[name=tabscope]')) r.checked = r.value === settings.tabScope;
  const full = settings.siteMode === 'all' && settings.tabScope === 'all';
  el('access-chip').dataset.tone = full ? 'warn' : 'ok';
  el('access-chip-text').textContent = full ? 'Full access' : 'Restricted';
  el('welcome-restrict').disabled = !full;
  siteList('allowed', settings.allowedSites, 'allowed');
  siteList('blocked', settings.blockedSites, 'blocked');
  el('grants').textContent = data.grants.length ? data.grants.join(', ') : 'None';
  el('clear-grants').disabled = data.grants.length === 0;
}

async function save(patch) {
  try {
    await send('settings_set', { settings: patch });
    saved();
  } catch (err) {
    el('site-error').textContent = err.message;
  }
  load();
}

el('label').addEventListener('change', (e) => save({ label: e.target.value }));
el('port').addEventListener('change', (e) => save({ port: Number(e.target.value) }));
for (const r of document.querySelectorAll('input[name=placement]')) r.addEventListener('change', () => save({ tabPlacement: r.value }));
for (const r of document.querySelectorAll('input[name=sitemode]')) r.addEventListener('change', () => save({ siteMode: r.value }));
for (const r of document.querySelectorAll('input[name=tabscope]')) r.addEventListener('change', () => save({ tabScope: r.value }));
el('welcome-restrict').addEventListener('click', () => save({ siteMode: 'ask', tabScope: 'agent' }));

for (const form of document.querySelectorAll('form.add')) {
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = form.querySelector('input');
    el('site-error').textContent = '';
    try {
      await send('site_add', { list: form.dataset.list, pattern: input.value });
      input.value = '';
      saved('Added');
    } catch (err) {
      el('site-error').textContent = err.message;
    }
    load();
  });
}

el('clear-grants').addEventListener('click', async () => {
  await send('grants_clear');
  saved('Cleared');
  load();
});

el('forget').addEventListener('click', async () => {
  el('forget').disabled = true;
  await send('forget_pairing');
  saved('Pairing removed');
  load();
});

if (location.hash === '#welcome') el('welcome').hidden = false;
await load();
setInterval(load, 3000);
