import { ext, sleep, ToolError } from '../lib/ext.js';
import { runInPage } from './page.js';

const MAX_SIDE = 1568;
const MIN_INTERVAL_MS = 600; // Chromium allows about two captures per second.
let lastCapture = 0;

/** Last screenshot geometry per tab, to map screenshot pixels back to CSS pixels. */
const geometry = new Map();

export function toCssPoint(tabId, x, y) {
  const g = geometry.get(tabId);
  if (!g) return { x, y };
  return { x: g.offsetX + x / g.scale, y: g.offsetY + y / g.scale };
}

export function forgetGeometry(tabId) {
  geometry.delete(tabId);
}

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  return btoa(binary);
}

/**
 * Captures the visible viewport of a tab, optionally cropped to an element.
 * The tab is activated in its own window first; other windows are not touched.
 */
export async function captureTab(tab, { ref, format = 'jpeg', quality = 75 } = {}) {
  if (!tab.active) {
    await ext.tabs.update(tab.id, { active: true });
    await sleep(180);
  }
  const win = await ext.windows.get(tab.windowId);
  if (win.state === 'minimized') {
    await ext.windows.update(win.id, { state: 'normal' });
    await sleep(300);
  }
  let rect = null;
  if (ref) rect = await runInPage(tab, 'rect', { ref });
  const vp = await runInPage(tab, 'viewport', { hideIndicator: true });
  // captureVisibleTab targets a window. Discard the result if the user switches tabs.
  let switched = false;
  const onActivated = ({ windowId, tabId }) => {
    if (windowId === tab.windowId && tabId !== tab.id) switched = true;
  };
  const checkTarget = async () => {
    const current = await ext.tabs.get(tab.id);
    if (switched || !current.active || current.windowId !== tab.windowId || current.url !== vp.url) {
      throw new ToolError('The active tab or page changed. Retry the screenshot.');
    }
  };
  let dataUrl;
  ext.tabs.onActivated.addListener(onActivated);
  try {
    await sleep(Math.max(0, lastCapture + MIN_INTERVAL_MS - Date.now()) + 40);
    await checkTarget();
    lastCapture = Date.now();
    dataUrl = await ext.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    await checkTarget();
  } catch (err) {
    throw new ToolError(`Could not capture the tab: ${err.message}`);
  } finally {
    ext.tabs.onActivated.removeListener(onActivated);
    runInPage(tab, 'viewport', { hideIndicator: false }).catch(() => {});
  }
  const blob = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(blob);
  const ratio = bitmap.width / vp.width; // device pixels per CSS pixel in the capture
  let sx = 0;
  let sy = 0;
  let sw = bitmap.width;
  let sh = bitmap.height;
  let offsetX = 0;
  let offsetY = 0;
  if (rect) {
    sx = Math.round(rect.x * ratio);
    sy = Math.round(rect.y * ratio);
    sw = Math.max(1, Math.round(rect.width * ratio));
    sh = Math.max(1, Math.round(rect.height * ratio));
    offsetX = rect.x;
    offsetY = rect.y;
  }
  const cssW = sw / ratio;
  const cssH = sh / ratio;
  const scale = Math.min(1, MAX_SIDE / Math.max(cssW, cssH));
  const outW = Math.max(1, Math.round(cssW * scale));
  const outH = Math.max(1, Math.round(cssH * scale));
  const canvas = new OffscreenCanvas(outW, outH);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, outW, outH);
  bitmap.close?.();
  const mimeType = format === 'png' ? 'image/png' : 'image/jpeg';
  const out = await canvas.convertToBlob({ type: mimeType, quality: Math.min(100, Math.max(10, quality)) / 100 });
  geometry.set(tab.id, { scale, offsetX, offsetY });
  const note = scale < 1 ? ` Scaled to ${Math.round(scale * 100)}%; click x/y in this image are converted automatically.` : '';
  return {
    image: { data: toBase64(await out.arrayBuffer()), mimeType },
    text: `${rect ? `Screenshot of ${rect.description}` : 'Screenshot of the visible page'}: ${outW}×${outH} px (viewport ${vp.width}×${vp.height} CSS px, scrolled to ${vp.scrollX},${vp.scrollY}).${note}`,
  };
}
