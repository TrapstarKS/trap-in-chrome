#!/usr/bin/env node
// Builds the browser extensions into dist/ and, with --release, packages release archives.
// Usage: node scripts/build.mjs [--release]
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createZip } from './zip.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const VERSION = pkg.version;
const HOMEPAGE = 'https://github.com/TrapstarKS/trap-in-chrome';
const SRC = path.join(root, 'extension', 'src');
const DIST = path.join(root, 'dist');

const ICONS = { 16: 'icons/icon-16.png', 32: 'icons/icon-32.png', 48: 'icons/icon-48.png', 128: 'icons/icon-128.png' };
const ACTION_ICONS = { 16: 'icons/icon-16.png', 32: 'icons/icon-32.png', 48: 'icons/icon-48.png' };
const DESCRIPTION = 'Let AI apps on your computer use this browser through a local MCP server. You choose which sites and tabs they may use.';

export function manifestFor(target) {
  const common = {
    name: 'Trap in Chrome',
    short_name: 'Trap in Chrome',
    version: VERSION,
    description: DESCRIPTION,
    homepage_url: HOMEPAGE,
    icons: ICONS,
    options_ui: { page: 'ui/options.html', open_in_tab: true },
  };
  if (target === 'chromium') {
    return {
      manifest_version: 3,
      ...common,
      minimum_chrome_version: '116',
      permissions: ['tabs', 'tabGroups', 'scripting', 'storage', 'alarms'],
      host_permissions: ['<all_urls>'],
      background: { service_worker: 'background.js', type: 'module' },
      action: { default_title: 'Trap in Chrome', default_popup: 'ui/popup.html', default_icon: ACTION_ICONS },
    };
  }
  if (target === 'firefox') {
    return {
      manifest_version: 2,
      ...common,
      permissions: ['tabs', 'tabGroups', 'scripting', 'storage', 'alarms', '<all_urls>'],
      background: { page: 'background.html', persistent: true },
      browser_action: { default_title: 'Trap in Chrome', default_popup: 'ui/popup.html', default_icon: ACTION_ICONS },
      browser_specific_settings: {
        gecko: {
          id: 'trap-in-chrome@trapstarks.github.io',
          strict_min_version: '140.0',
          data_collection_permissions: { required: ['none'] },
        },
      },
    };
  }
  throw new Error(`Unknown target ${target}`);
}

function listFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out.sort();
}

function buildTarget(target) {
  const out = path.join(DIST, target);
  fs.rmSync(out, { recursive: true, force: true });
  const files = listFiles(SRC).filter((f) => {
    if (f === 'icons/logo.svg') return false;
    if (target === 'chromium' && f === 'background.html') return false;
    return true;
  });
  for (const f of files) {
    const dest = path.join(out, f);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(SRC, f), dest);
  }
  fs.copyFileSync(path.join(root, 'LICENSE'), path.join(out, 'LICENSE'));
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifestFor(target), null, 2) + '\n');
  return out;
}

function zipDir(dir, { prefix = '', modes = {} } = {}) {
  const entries = listFiles(dir).map((f) => ({
    name: prefix + f,
    data: fs.readFileSync(path.join(dir, f)),
    mode: modes[f] ?? 0o644,
  }));
  return createZip(entries);
}

function stageServer() {
  const stage = path.join(DIST, 'trap-in-chrome-mcp');
  fs.rmSync(stage, { recursive: true, force: true });
  const serverDir = path.join(root, 'server');
  for (const f of listFiles(serverDir)) {
    if (f.startsWith('node_modules/')) continue;
    const dest = path.join(stage, f);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(serverDir, f), dest);
  }
  if (fs.existsSync(path.join(root, 'LICENSE'))) fs.copyFileSync(path.join(root, 'LICENSE'), path.join(stage, 'LICENSE'));
  return stage;
}

function checkVersions() {
  const serverPkg = JSON.parse(fs.readFileSync(path.join(root, 'server', 'package.json'), 'utf8'));
  if (serverPkg.version !== VERSION) {
    throw new Error(`Version mismatch: package.json ${VERSION}, server/package.json ${serverPkg.version}`);
  }
  const content = fs.readFileSync(path.join(SRC, 'content.js'), 'utf8');
  if (!content.includes(`version: '${VERSION}'`)) throw new Error(`extension/src/content.js does not declare version ${VERSION}`);
}

function main() {
  const release = process.argv.includes('--release');
  checkVersions();
  fs.mkdirSync(DIST, { recursive: true });
  const built = ['chromium', 'firefox'].map((t) => [t, buildTarget(t)]);
  for (const [t, dir] of built) console.log(`built ${t.padEnd(8)} -> ${path.relative(root, dir)}`);
  if (!release) return;

  const releaseDir = path.join(DIST, 'release');
  fs.rmSync(releaseDir, { recursive: true, force: true });
  fs.mkdirSync(releaseDir, { recursive: true });
  const artifacts = [
    [`trap-in-chrome-chromium-${VERSION}.zip`, zipDir(path.join(DIST, 'chromium'))],
    [`trap-in-chrome-firefox-${VERSION}.zip`, zipDir(path.join(DIST, 'firefox'))],
    [
      `trap-in-chrome-mcp-${VERSION}.zip`,
      zipDir(stageServer(), { prefix: 'trap-in-chrome-mcp/', modes: { 'bin/trap-in-chrome-mcp.js': 0o755 } }),
    ],
  ];
  const sums = [];
  for (const [name, data] of artifacts) {
    fs.writeFileSync(path.join(releaseDir, name), data);
    const hash = crypto.createHash('sha256').update(data).digest('hex');
    sums.push(`${hash}  ${name}`);
    console.log(`packed ${name} (${(data.length / 1024).toFixed(1)} KiB)`);
  }
  fs.writeFileSync(path.join(releaseDir, 'SHA256SUMS.txt'), sums.join('\n') + '\n');
  console.log(`checksums -> ${path.relative(root, path.join(releaseDir, 'SHA256SUMS.txt'))}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(`build failed: ${err.message}`);
    process.exit(1);
  }
}
