import { constants } from 'node:fs';
import { lstat, open, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

/** Opt-in folder where the screenshot tool may save images. Nothing is saved without it. */
export const SCREENSHOT_DIR_ENV = 'TRAP_IN_CHROME_SCREENSHOT_DIR';

const MAX_BYTES = 25 * 1024 * 1024;
const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,119}\.(png|jpe?g)$/i;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;

export class ScreenshotFileError extends Error {}

/**
 * Checks `path` for the screenshot tool before anything is captured. Only a plain file name
 * inside the configured folder is accepted: no folders, no "..", no absolute paths.
 * Returns { name, format } where format is the image format the name implies.
 */
export function checkScreenshotName(path, format) {
  if (typeof path !== 'string' || !path.trim()) throw new ScreenshotFileError('path must be a file name such as "checkout.png".');
  const name = path.trim();
  if (/[\\/]/.test(name) || name.includes('..') || isAbsolute(name)) {
    throw new ScreenshotFileError(`path must be a plain file name such as "checkout.png", without folders; screenshots are saved in the folder set by ${SCREENSHOT_DIR_ENV}.`);
  }
  if (!NAME.test(name) || WINDOWS_RESERVED.test(name) || /[. ]$/.test(name.replace(/\.(png|jpe?g)$/i, ''))) {
    throw new ScreenshotFileError('path must be a file name of letters, digits, spaces, dots, dashes or underscores, at most 124 characters, ending in .png, .jpg or .jpeg.');
  }
  const implied = /\.png$/i.test(name) ? 'png' : 'jpeg';
  if (format && format !== implied) throw new ScreenshotFileError(`format "${format}" does not match the file name ${JSON.stringify(name)}; use .${format === 'png' ? 'png' : 'jpg'} or leave format out.`);
  return { name, format: implied };
}

/** The configured folder, resolved, or an error explaining how to enable saving. */
export async function screenshotDir(env = process.env) {
  const configured = env[SCREENSHOT_DIR_ENV];
  if (!configured) {
    throw new ScreenshotFileError(
      `Saving screenshots is off. The user can turn it on by setting ${SCREENSHOT_DIR_ENV} to a folder in the MCP server's environment. Without path, the image is returned inline.`,
    );
  }
  if (!isAbsolute(configured)) throw new ScreenshotFileError(`${SCREENSHOT_DIR_ENV} must be an absolute folder path.`);
  let dir;
  try {
    dir = await realpath(configured);
    if (!(await stat(dir)).isDirectory()) throw new Error('not a folder');
  } catch {
    throw new ScreenshotFileError(`The folder in ${SCREENSHOT_DIR_ENV} does not exist or is not a folder.`);
  }
  return dir;
}

function looksLike(bytes, mimeType) {
  if (mimeType === 'image/png') return bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (mimeType === 'image/jpeg') return bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  return false;
}

/** Refuses a name that is already taken, before anything is captured. */
export async function ensureFree(dir, name) {
  if (await lstat(join(dir, name)).catch(() => null)) {
    throw new ScreenshotFileError(`${name} already exists in the screenshot folder. Choose another file name; existing files are never overwritten.`);
  }
}

/**
 * Writes the image to `dir/name`. Never overwrites, never follows links, and only writes data
 * that really is an image of the expected format. Returns the absolute path.
 */
export async function saveScreenshot({ dir, name, format, image }) {
  const mimeType = format === 'png' ? 'image/png' : 'image/jpeg';
  if (!image?.data || image.mimeType !== mimeType) throw new ScreenshotFileError('The browser did not return an image in the expected format, so nothing was saved.');
  if (typeof image.data !== 'string' || image.data.length > Math.ceil((MAX_BYTES * 4) / 3) + 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)) {
    throw new ScreenshotFileError('The image data is invalid or too large, so nothing was saved.');
  }
  const bytes = Buffer.from(image.data, 'base64');
  if (!looksLike(bytes, mimeType)) throw new ScreenshotFileError('The image data is not a valid image, so nothing was saved.');
  const full = join(dir, name);
  const existing = await lstat(full).catch(() => null);
  if (existing) throw new ScreenshotFileError(`${name} already exists in the screenshot folder. Choose another file name; existing files are never overwritten.`);
  let handle;
  try {
    handle = await open(full, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  } catch (err) {
    if (err.code === 'EEXIST') throw new ScreenshotFileError(`${name} already exists in the screenshot folder. Choose another file name; existing files are never overwritten.`);
    throw new ScreenshotFileError(`Could not save the screenshot: ${err.code || err.message}.`);
  }
  try {
    await handle.writeFile(bytes);
  } finally {
    await handle.close();
  }
  return full;
}
