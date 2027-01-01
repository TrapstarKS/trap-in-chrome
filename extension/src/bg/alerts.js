export function armAlerts(origin, channel, deadline, { dialogs = false, report = true } = {}) {
  if (location.origin !== origin || Date.now() >= deadline || typeof window === 'undefined') return false;
  const originals = new Map();
  for (const name of ['alert', 'confirm', 'prompt']) {
    if (name === 'alert' ? !report : !dialogs) continue;
    const desc = Object.getOwnPropertyDescriptor(window, name);
      if (desc?.writable && typeof desc.value === 'function' &&
        /^function\s*\w*\s*\(\s*\)\s*\{\s*\[native code\]\s*\}$/.test(Function.prototype.toString.call(desc.value))) {
      originals.set(name, desc);
    } else if (name !== 'alert') {
      return false;
    }
  }
  if (!originals.size) return false;
  const start = channel + ':start';
  const end = channel + ':end';
  const done = channel + ':done';
  const answer = channel + ':answer';
  let current = null;
  let expired = false;
  let asking = false;

  function primitive(value) {
    if (value === undefined) return '';
    if (value !== null && ['object', 'function', 'symbol'].includes(typeof value)) return null;
    return String(value);
  }

  function ask(type, message, initial, scope) {
    const cancel = type === 'confirm' ? false : null;
    if (asking || Date.now() >= deadline) return cancel;
    let reply = null;
    function receive(event) {
      if (typeof event.detail === 'string' && event.detail.length <= 4101) reply = event.detail;
    }
    asking = true;
    try {
      window.addEventListener(answer, receive, { once: true });
      const detail = primitive(message)?.slice(0, 513) ?? null;
      window.dispatchEvent(new CustomEvent(channel + ':' + type, { detail }));
    } finally {
      window.removeEventListener(answer, receive);
      asking = false;
    }
    if (scope !== current || Date.now() >= deadline) return cancel;
    if (type === 'confirm') return reply === 'accept';
    if (reply === 'accept') return primitive(initial);
    return reply?.startsWith('text:') ? reply.slice(5) : null;
  }

  function restore() {
    const wrappers = current;
    current = null;
    if (!wrappers) return;
    for (const [name, wrapper] of wrappers) {
      if (Object.getOwnPropertyDescriptor(window, name)?.value === wrapper) {
        Object.defineProperty(window, name, originals.get(name));
      }
    }
  }

  function begin() {
    if (expired || current || Date.now() >= deadline) return;
    const scope = new Map();
    for (const [name, original] of originals) {
      const desc = Object.getOwnPropertyDescriptor(window, name);
      if (!desc?.writable || desc.value !== original.value) {
        if (name === 'alert') continue;
        return;
      }
      function wrapper(message, initial) {
        if (scope !== current) return original.value.apply(window, arguments);
        if (name !== 'alert') return ask(name, message, initial, scope);
        const detail = primitive(message)?.slice(0, 512) ?? '[object]';
        window.dispatchEvent(new CustomEvent(channel, { detail }));
      }
      scope.set(name, wrapper);
    }
    current = scope;
    // Emergency cleanup if the page interrupts delivery of the end event.
    queueMicrotask(() => { if (current === scope) restore(); });
    for (const [name, wrapper] of scope) {
      Object.defineProperty(window, name, { ...originals.get(name), value: wrapper });
    }
    if (dialogs) window.dispatchEvent(new Event(channel + ':ready'));
  }

  function cleanup() {
    expired = true;
    clearTimeout(timer);
    window.removeEventListener(start, begin);
    window.removeEventListener(end, restore);
    window.removeEventListener(done, cleanup);
    window.removeEventListener('pagehide', cleanup);
    restore();
  }
  const timer = setTimeout(cleanup, Math.min(15_000, deadline - Date.now()));
  window.addEventListener(start, begin);
  window.addEventListener(end, restore);
  window.addEventListener(done, cleanup);
  window.addEventListener('pagehide', cleanup);
  return true;
}
