/**
 * Serialized into the top frame's MAIN world. It receives no tool arguments,
 * element refs, client data or extension APIs. Never trust a page-world result.
 * The isolated agent brackets only its synchronous input dispatches with events.
 */
export function armAlerts(origin, channel, deadline) {
  if (location.origin !== origin || Date.now() >= deadline || typeof window === 'undefined') return false;
  const original = Object.getOwnPropertyDescriptor(window, 'alert');
  // Leave application-provided functions, getters and locked properties alone.
  if (!original?.writable || typeof original.value !== 'function' ||
      !/^function\s*\w*\s*\(\s*\)\s*\{\s*\[native code\]\s*\}$/.test(Function.prototype.toString.call(original.value))) return false;
  const start = channel + ':start';
  const end = channel + ':end';
  const done = channel + ':done';
  let current = null;
  let expired = false;
  function restore() {
    const wrapper = current;
    current = null;
    if (wrapper && Object.getOwnPropertyDescriptor(window, 'alert')?.value === wrapper) {
      Object.defineProperty(window, 'alert', original);
    }
  }
  function begin() {
    if (expired || current || Date.now() >= deadline ||
        Object.getOwnPropertyDescriptor(window, 'alert')?.value !== original.value) return;
    function alert(message) {
      // A page may retain a reference to the wrapper after this event.
      if (current !== alert || Date.now() >= deadline) return original.value.apply(window, arguments);
      // Never read object properties or call user-defined string conversion.
      const object = (typeof message === 'object' && message !== null) || typeof message === 'function';
      const text = !arguments.length ? '' : object ? '[object]' : String(message).slice(0, 512);
      window.dispatchEvent(new CustomEvent(channel, { detail: text }));
    }
    Object.defineProperty(window, 'alert', { ...original, value: alert });
    current = alert;
    // Emergency cleanup if the page interrupts delivery of the end event.
    queueMicrotask(() => { if (current === alert) restore(); });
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
