import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const APP_NAME = 'trap-in-chrome';
export const DEFAULT_PORT = 18727;
export const BRIDGE_PATH = '/bridge';
export const PROTOCOL_VERSION = 1;

/** Directory that stores pairings and the local hub secret. */
export function configDir(env = process.env, platform = process.platform) {
  if (env.TRAP_IN_CHROME_HOME) return path.resolve(env.TRAP_IN_CHROME_HOME);
  const home = os.homedir();
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', APP_NAME);
  if (platform === 'win32') return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), APP_NAME);
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), APP_NAME);
}

export function resolvePort(env = process.env) {
  const raw = env.TRAP_IN_CHROME_PORT;
  if (raw === undefined || raw === '') return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`TRAP_IN_CHROME_PORT must be an integer between 1024 and 65535, got "${raw}"`);
  }
  return port;
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ }
  }
  return dir;
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    // JSON.parse errors can quote part of a private file, including pairing keys.
    if (err instanceof SyntaxError) throw new Error(`Could not read ${file}: invalid JSON.`);
    throw new Error(`Could not read ${file}: ${err.message}`);
  }
}

/**
 * Resolves the folder an opt-in variable points to. Errors use ErrorType, and `off` explains how
 * to turn the feature on (%s is the variable name).
 */
export async function configuredFolder(env, name, ErrorType, off) {
  const configured = env[name];
  if (!configured) throw new ErrorType(off.replace('%s', name));
  if (!path.isAbsolute(configured)) throw new ErrorType(`${name} must be an absolute folder path.`);
  const dir = await fs.promises.realpath(configured).catch(() => null);
  if (!dir || !(await fs.promises.stat(dir)).isDirectory()) throw new ErrorType(`The folder in ${name} does not exist or is not a folder.`);
  return dir;
}

/** Writes JSON readable only by the current user, replacing the file atomically. */
export function writeJsonPrivate(file, data) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * Returns the shared secret that lets several MCP server processes of the same user
 * join one local hub. Created once with an atomic link so concurrent starts agree.
 */
export function loadOrCreateHubSecret(dir) {
  ensureDir(dir);
  const file = path.join(dir, 'hub.secret');
  const read = () => {
    const value = fs.readFileSync(file, 'utf8').trim();
    if (value.length < 32) throw new Error(`${file} is invalid; delete it and restart`);
    return value;
  };
  try {
    return read();
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, randomBytes(32).toString('base64url') + '\n', { mode: 0o600 });
  try {
    fs.linkSync(tmp, file);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return read();
}
