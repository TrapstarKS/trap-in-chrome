import { el, send } from './messaging.js';

const id = new URLSearchParams(location.search).get('id');
let timer;
let error = '';

function finish(text) {
  clearInterval(timer);
  el('actions').hidden = true;
  el('countdown').textContent = text;
  setTimeout(() => window.close(), 600);
}

async function answer(decision) {
  for (const b of document.querySelectorAll('button')) b.disabled = true;
  try {
    const accepted = await send('prompt_answer', { id, decision });
    if (!accepted) return finish('This request is no longer active.');
    finish(decision === 'deny' ? 'Denied.' : 'Allowed.');
  } catch (err) {
    error = err.message;
    el('countdown').textContent = error;
    for (const b of document.querySelectorAll('button')) b.disabled = false;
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
    const left = Math.max(0, Math.ceil((request.expiresAt - Date.now()) / 1000));
    el('countdown').textContent = error || `Expires in ${left} s`;
    if (left <= 0) finish('Expired.');
  };
  timer = setInterval(tick, 1000);
  tick();
  el('session').focus();
}
