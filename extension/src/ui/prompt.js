import { el, send } from './messaging.js';

const id = new URLSearchParams(location.search).get('id');

function finish(text) {
  el('actions').hidden = true;
  el('countdown').textContent = text;
  setTimeout(() => window.close(), 600);
}

async function answer(decision) {
  for (const b of document.querySelectorAll('button')) b.disabled = true;
  try {
    await send('prompt_answer', { id, decision });
    finish(decision === 'deny' ? 'Denied.' : 'Allowed.');
  } catch (err) {
    el('countdown').textContent = err.message;
  }
}

const request = await send('prompt_get', { id }).catch(() => null);
if (!request) {
  el('origin').textContent = 'This request has expired.';
  el('explain').hidden = true;
  finish('Closing…');
} else {
  el('origin').textContent = request.display;
  el('explain').textContent =
    request.tabScope === 'all'
      ? 'If you allow it, AI agents can read and interact with this site in any regular tab. They cannot read your saved passwords or cookies.'
      : 'If you allow it, the agent can read and interact with this site in tabs it opened or tabs you shared. It cannot read your saved passwords or cookies, or use your other tabs.';
  el('who').innerHTML = '';
  const strong = document.createElement('strong');
  strong.textContent = request.sessionLabel;
  el('who').append(strong, document.createTextNode(' wants to use this site'));
  document.title = `${request.display} · Site access request`;
  el('session').addEventListener('click', () => answer('session'));
  el('always').addEventListener('click', () => answer('always'));
  el('deny').addEventListener('click', () => answer('deny'));
  const tick = () => {
    const left = Math.max(0, Math.round((request.expiresAt - Date.now()) / 1000));
    el('countdown').textContent = `Expires in ${left} s`;
    if (left <= 0) finish('Expired.');
  };
  tick();
  setInterval(tick, 1000);
  el('session').focus();
}
