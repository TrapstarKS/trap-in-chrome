import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { manifestFor } from '../scripts/build.mjs';
import { createZip, readZip } from '../scripts/zip.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

test('versions agree across packages', () => {
  const server = JSON.parse(fs.readFileSync(path.join(root, 'server', 'package.json'), 'utf8'));
  assert.equal(server.version, pkg.version);
  assert.match(fs.readFileSync(path.join(root, 'extension', 'src', 'content.js'), 'utf8'), new RegExp(`version: '${pkg.version}'`));
  assert.equal(manifestFor('chromium').version, pkg.version);
});

test('manifests reference files that exist and request only needed permissions', () => {
  const src = path.join(root, 'extension', 'src');
  const chromium = manifestFor('chromium');
  assert.equal(chromium.manifest_version, 3);
  assert.deepEqual(chromium.permissions.sort(), ['alarms', 'scripting', 'storage', 'tabGroups', 'tabs']);
  assert.ok(!chromium.permissions.includes('debugger') && !chromium.permissions.includes('cookies'));
  assert.ok(!('content_scripts' in chromium), 'the page agent is injected on demand only');
  assert.ok(!('externally_connectable' in chromium));
  const firefox = manifestFor('firefox');
  assert.equal(firefox.browser_specific_settings.gecko.id, 'trap-in-chrome@trapstarks.github.io');
  for (const m of [chromium, firefox]) {
    const files = [
      ...Object.values(m.icons),
      m.options_ui.page,
      (m.action ?? m.browser_action).default_popup,
      m.background.service_worker ?? m.background.page,
    ];
    for (const f of files) assert.ok(fs.existsSync(path.join(src, f)), `${f} exists`);
  }
});

test('zip writer is deterministic and readable', () => {
  const entries = [
    { name: 'b.txt', data: Buffer.from('b'.repeat(1000)) },
    { name: 'a/x.js', data: Buffer.from('console.log(1)'), mode: 0o755 },
    { name: 'é.txt', data: Buffer.from([0, 1, 2, 3]) },
  ];
  const z1 = createZip(entries);
  const z2 = createZip([...entries].reverse());
  assert.ok(z1.equals(z2), 'same bytes regardless of input order');
  const read = readZip(z1);
  assert.deepEqual(read.map((e) => e.name), ['a/x.js', 'b.txt', 'é.txt']);
  assert.equal(read[1].data.toString(), 'b'.repeat(1000));
  assert.equal(read[0].mode & 0o777, 0o755);
});

test('page agent key parser understands names, combos and sequences', () => {
  const code = fs.readFileSync(path.join(root, 'extension', 'src', 'content.js'), 'utf8');
  const sandbox = { Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 } };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  const { parseKeys } = sandbox.__trapInChrome._test;
  const [enter] = parseKeys('Enter');
  assert.equal(enter.key, 'Enter');
  assert.equal(enter.keyCode, 13);
  const [combo] = parseKeys('Control+Shift+a');
  assert.equal(combo.key, 'A');
  assert.equal(combo.code, 'KeyA');
  assert.equal(combo.mods.ctrlKey, true);
  assert.equal(combo.mods.shiftKey, true);
  const seq = parseKeys('Meta+A Backspace ArrowDown');
  assert.deepEqual(Array.from(seq, (p) => p.key), ['a', 'Backspace', 'ArrowDown']);
  assert.equal(seq[0].mods.metaKey, true);
  const [plus] = parseKeys('Control++');
  assert.equal(plus.key, '+');
  assert.equal(plus.mods.ctrlKey, true);
  assert.throws(() => parseKeys('Hyper+Q'), /Unknown key/);
  assert.equal(parseKeys('Space')[0].char, ' ');
  assert.equal(parseKeys('F5')[0].keyCode, 116);
});
