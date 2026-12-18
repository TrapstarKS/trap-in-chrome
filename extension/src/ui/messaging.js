export const ext = globalThis.browser ?? globalThis.chrome;

/** Sends a message to the background and unwraps { ok, result | error }. */
export async function send(type, data = {}) {
  const reply = await ext.runtime.sendMessage({ type, ...data });
  if (!reply) throw new Error('The extension background did not answer. Try again.');
  if (!reply.ok) throw new Error(reply.error || 'Unknown error');
  return reply.result;
}

export function el(id) {
  return document.getElementById(id);
}

export function formatCode(value) {
  const clean = String(value).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  return clean.length > 4 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
}
