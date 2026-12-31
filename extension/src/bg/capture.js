import { ext, sleep, ToolError } from '../lib/ext.js';
import { runInPage } from './page.js';

const MAX_SIDE = 1568;
const MIN_INTERVAL_MS = 600; // Chromium allows about two captures per second.
let lastCapture = 0;

/** A new page gets a new entry even when a reload keeps the same URL and tab id. */
const geometry = new Map();

ext.tabs.onRemoved.addListener(forgetGeometry);
ext.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === 'loading' || change.url != null) forgetGeometry(tabId);
});

export function toCssPoint(tabId, x, y) {
  const g = geometry.get(tabId)?.transform;
  if (!g) return { x, y };
  return { x: g.offsetX + x / g.scaleX, y: g.offsetY + y / g.scaleY };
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

/** Checks a clip rectangle in CSS viewport pixels: { x, y, width, height }. */
export function checkClip(clip) {
  if (clip == null) return null;
  if (typeof clip !== 'object' || Array.isArray(clip)) throw new ToolError('clip must be an object { x, y, width, height } in CSS pixels of the viewport.');
  const out = {};
  for (const key of ['x', 'y', 'width', 'height']) {
    const v = clip[key];
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new ToolError(`clip.${key} must be a number (CSS pixels of the viewport).`);
    out[key] = v;
  }
  if (out.width < 1 || out.height < 1) throw new ToolError('clip.width and clip.height must be at least 1 CSS pixel.');
  return out;
}

/**
 * The part of `r` inside the viewport, or null when nothing of it is visible.
 * `clipped` says whether anything was cut off.
 */
export function clampToViewport(r, vp) {
  const x = Math.max(0, r.x);
  const y = Math.max(0, r.y);
  const right = Math.min(vp.width, r.x + r.width);
  const bottom = Math.min(vp.height, r.y + r.height);
  if (right - x < 1 || bottom - y < 1) return null;
  const clipped = x !== r.x || y !== r.y || right !== r.x + r.width || bottom !== r.y + r.height;
  return { x, y, width: right - x, height: bottom - y, clipped };
}

/**
 * Captures the visible viewport of a tab, optionally cropped to an element or a rectangle.
 * The tab is activated in its own window first, unless `focus` is false; other windows are
 * not touched.
 */
export async function captureTab(tab, { ref, clip, format = 'jpeg', quality = 75, focus = true, isPaused = () => false } = {}) {
  const checkRunning = () => {
    if (isPaused()) throw new ToolError('Screenshot canceled because the user paused agents.', 'PAUSED');
  };
  const area = checkClip(clip);
  const win = await ext.windows.get(tab.windowId);
  checkRunning();
  if (!focus && (!tab.active || win.state === 'minimized')) {
    throw new ToolError(
      `Tab ${tab.id} is not showing (${tab.active ? 'its window is minimized' : 'another tab is in front of it'}), and focus:false asks not to bring it forward. ` +
        'Browsers can only capture the visible tab: retry with focus:true (the default), or read the page with read_page or get_text, which work in background tabs.',
    );
  }
  if (!tab.active) {
    await ext.tabs.update(tab.id, { active: true });
    await sleep(180);
  }
  if (win.state === 'minimized') {
    checkRunning();
    await ext.windows.update(win.id, { state: 'normal' });
    await sleep(300);
  }
  const page = geometry.get(tab.id) ?? {};
  geometry.set(tab.id, page);
  let rect = null;
  let vp;
  let crop = null;
  let cropNote = '';
  // captureVisibleTab targets a window. Discard the result if the user switches tabs.
  let switched = false;
  const onActivated = ({ windowId, tabId }) => {
    if (windowId === tab.windowId && tabId !== tab.id) switched = true;
  };
  const checkTarget = async () => {
    const current = await ext.tabs.get(tab.id);
    checkRunning();
    if (switched || geometry.get(tab.id) !== page || !current.active || current.windowId !== tab.windowId || current.url !== (vp?.url ?? tab.url)) {
      throw new ToolError('The active tab or page changed. Retry the screenshot.');
    }
  };
  let dataUrl;
  let restoreIndicator = false;
  ext.tabs.onActivated.addListener(onActivated);
  try {
    // Leave Stop visible during the cooldown and measure the crop after the wait.
    const delay = lastCapture + MIN_INTERVAL_MS - Date.now();
    if (delay > 0) await sleep(delay);
    await checkTarget();
    if (ref) {
      rect = await runInPage(tab, 'rect', { ref });
      checkRunning();
    }
    restoreIndicator = true;
    vp = await runInPage(tab, 'viewport', { hideIndicator: true });
    if (!(vp.width > 0 && vp.height > 0)) throw new ToolError('The viewport has no visible area. Show the tab and retry the screenshot.');
    if (rect && rect.doc !== vp.doc) throw new ToolError('The page changed. Read the page again for a fresh ref.');
    if (rect || area) {
      crop = clampToViewport(rect || area, vp);
      if (!crop) {
        throw new ToolError(
          rect
            ? `${rect.description} is outside the visible viewport. Scroll it into view first (scroll with its ref).`
            : `The clip rectangle is outside the viewport (${vp.width}×${vp.height} CSS px). Use CSS pixel coordinates of the visible page.`,
        );
      }
      if (crop.clipped) cropNote = ` Only the part inside the viewport was captured (x ${Math.round(crop.x)}, y ${Math.round(crop.y)}, ${Math.round(crop.width)}×${Math.round(crop.height)} CSS px).`;
    }
    await sleep(40);
    await checkTarget();
    lastCapture = Date.now();
    dataUrl = await ext.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    await checkTarget();
  } catch (err) {
    if (err instanceof ToolError) throw err;
    throw new ToolError(`Could not capture the tab: ${err.message}`);
  } finally {
    ext.tabs.onActivated.removeListener(onActivated);
    if (restoreIndicator) await runInPage(tab, 'viewport', { hideIndicator: false }, 2000).catch(() => {});
  }
  const blob = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(blob);
  // At fractional zoom the browser rounds each dimension to whole device pixels.
  const ratioX = bitmap.width / vp.width;
  const ratioY = bitmap.height / vp.height;
  let sx = 0;
  let sy = 0;
  let sw = bitmap.width;
  let sh = bitmap.height;
  let offsetX = 0;
  let offsetY = 0;
  if (crop) {
    sx = Math.min(bitmap.width - 1, Math.round(crop.x * ratioX));
    sy = Math.min(bitmap.height - 1, Math.round(crop.y * ratioY));
    sw = Math.max(1, Math.min(bitmap.width - sx, Math.round(crop.width * ratioX)));
    sh = Math.max(1, Math.min(bitmap.height - sy, Math.round(crop.height * ratioY)));
    offsetX = sx / ratioX;
    offsetY = sy / ratioY;
  }
  const cssW = sw / ratioX;
  const cssH = sh / ratioY;
  const scale = Math.min(1, MAX_SIDE / Math.max(cssW, cssH));
  const outW = Math.max(1, Math.round(cssW * scale));
  const outH = Math.max(1, Math.round(cssH * scale));
  let canvas;
  try {
    canvas = new OffscreenCanvas(outW, outH);
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, outW, outH);
  } finally {
    bitmap.close?.();
  }
  const mimeType = format === 'png' ? 'image/png' : 'image/jpeg';
  const out = await canvas.convertToBlob({ type: mimeType, quality: Math.min(100, Math.max(10, quality)) / 100 });
  const data = toBase64(await out.arrayBuffer());
  checkRunning();
  if (geometry.get(tab.id) !== page) throw new ToolError('The page changed. Retry the screenshot.');
  page.transform = { scaleX: outW / cssW, scaleY: outH / cssH, offsetX, offsetY };
  const notes = [];
  if (scale < 1) notes.push(`Scaled to ${Math.round(scale * 100)}%.`);
  if (crop) notes.push(`The image starts at CSS x ${Math.round(offsetX)}, y ${Math.round(offsetY)} of the viewport.`);
  if (scale < 1 || crop) notes.push('Click x/y measured in this image are converted to page coordinates automatically.');
  const what = rect ? `Screenshot of ${rect.description}` : area ? 'Screenshot of part of the visible page' : 'Screenshot of the visible page';
  return {
    image: { data, mimeType },
    text:
      `${what}: ${outW}×${outH} px (viewport ${vp.width}×${vp.height} CSS px, scrolled to ${vp.scrollX},${vp.scrollY}).${cropNote}` +
      (notes.length ? ` ${notes.join(' ')}` : '') +
      (vp.scroll ? ` ${vp.scroll}` : ''),
  };
}
