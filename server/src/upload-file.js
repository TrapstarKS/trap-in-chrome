import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { configuredFolder } from './config.js';

/** Opt-in folder whose files the agent may add to pages. Nothing is read without it. */
export const UPLOAD_DIR_ENV = 'TRAP_IN_CHROME_UPLOAD_DIR';

/** Bytes per message. Base64 makes each one a third larger. */
export const CHUNK_BYTES = 3 * 1024 * 1024;
const MAX_BYTES = 1024 * 1024 * 1024;

const TYPES = {
  '.avif': 'image/avif', '.gif': 'image/gif', '.heic': 'image/heic', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.webp': 'image/webp',
  '.m4v': 'video/x-m4v', '.mov': 'video/quicktime', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.m4a': 'audio/mp4', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav',
  '.csv': 'text/csv', '.json': 'application/json', '.pdf': 'application/pdf', '.txt': 'text/plain', '.zip': 'application/zip',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

export class UploadFileError extends Error {}

/** Only plain, visible file names: no folders, "..", control characters or NTFS streams. */
function checkName(name) {
  if (typeof name !== 'string' || !name || name.length > 255 || name.startsWith('.') || /[\\/:\x00-\x1f\x7f]/.test(name)) {
    throw new UploadFileError(`files must be plain file names such as "photo.jpg", without folders; they are read from the folder set by ${UPLOAD_DIR_ENV}.`);
  }
}

async function missing(dir, name) {
  const names = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isFile() && !e.name.startsWith('.')).map((e) => e.name).sort();
  const more = names.length > 30 ? ` and ${names.length - 30} more` : '';
  return new UploadFileError(`${JSON.stringify(name)} is not a file in the upload folder. ${names.length ? `Files there: ${names.slice(0, 30).map((n) => JSON.stringify(n)).join(', ')}${more}.` : 'The folder has no files.'}`);
}

/**
 * Opens the named files of the configured folder for reading, without following links.
 * Returns [{ name, size, type, lastModified, handle }]; the caller closes the handles.
 */
export async function openUploads(names, env = process.env) {
  names.forEach(checkName);
  if (new Set(names).size !== names.length) throw new UploadFileError('files lists the same name twice.');
  const dir = await configuredFolder(env, UPLOAD_DIR_ENV, UploadFileError, 'Adding files to pages is off. The user can turn it on by setting %s to a folder in the MCP server\'s environment; only files in that folder can be added.');
  const files = [];
  try {
    for (const name of names) {
      const full = join(dir, name);
      // Checked before opening too: opening a pipe would wait for a writer.
      if (!(await lstat(full).catch(() => null))?.isFile()) throw await missing(dir, name);
      let handle;
      try {
        handle = await open(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      } catch (err) {
        throw new UploadFileError(`Could not read ${JSON.stringify(name)}: ${err.code || err.message}.`);
      }
      files.push({ name, handle, type: TYPES[extname(name).toLowerCase()] ?? '' });
      const info = await handle.stat();
      if (!info.isFile()) throw await missing(dir, name);
      Object.assign(files.at(-1), { size: info.size, lastModified: Math.round(info.mtimeMs) });
    }
    if (files.reduce((sum, f) => sum + f.size, 0) > MAX_BYTES) throw new UploadFileError('The files are larger than 1 GB in total. Ask the user to add them.');
    return files;
  } catch (err) {
    await closeUploads(files);
    throw err;
  }
}

export async function closeUploads(files) {
  await Promise.all(files.map((f) => f.handle.close().catch(() => {})));
}

/** Yields { offset, data } with base64 pieces; fails if the file changed size since it was opened. */
export async function* readPieces(file) {
  const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, file.size + 1));
  let offset = 0;
  for (;;) {
    const { bytesRead } = await file.handle.read(buffer, 0, buffer.length, offset);
    if (!bytesRead) break;
    if (offset + bytesRead > file.size) break;
    yield { offset, data: buffer.toString('base64', 0, bytesRead) };
    offset += bytesRead;
  }
  if (offset !== file.size) throw new UploadFileError(`${JSON.stringify(file.name)} changed while it was being read, so nothing was added. Try again when it is finished.`);
}
