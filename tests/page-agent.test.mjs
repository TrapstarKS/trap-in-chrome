// Pure helpers of the page agent, loaded without a DOM.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadAgent() {
  const code = fs.readFileSync(path.join(root, 'extension', 'src', 'content.js'), 'utf8');
  const sandbox = { Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 } };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return sandbox.__trapInChrome._test;
}

const agent = loadAgent();

test('refs carry a short id of the page load', () => {
  assert.match(agent.docTag, /^[a-z0-9]{4}$/);
  const again = loadAgent();
  assert.match(again.docTag, /^[a-z0-9]{4}$/);
});

test('grep matches the supported pattern subset, case-insensitively', () => {
  const at = (p, line) => agent.compileGrep(p).find(line);
  const cases = [
    ['total', 'Grand TOTAL: 5', 6],
    ['Order #\\d+', 'see order #1001 now', 4],
    ['^\\s*Price:', '  price: 4', 0],
    ['^\\s*Price:', 'x price:', -1],
    ['error|warning', 'a Warning here', 2],
    ['(?:foo|bar) baz', 'x bar baz', 2],
    ['[a-z]{2,5}\\d', '--ab1', 2],
    ['[a-z]{2,5}\\d', '--a1', -1],
    ['café', 'CAFÉ au lait', 0],
    ['order #100[12]', 'Order #1002', 0],
    ['order #100[12]', 'Order #1003', -1],
    ['region$', 'main region', 5],
    ['region$', 'region main', -1],
    ['\\bcat\\b', 'concat cat', 7],
    ['colou?r', 'COLOR', 0],
    ['a{2,}b', 'ab aab', 3],
    ['(a|ab)*c', 'ababc', 0],
    ['[^0-9]+', '123', -1],
    ['[\\w-]+@', 'x-y@', 0],
    ['\\$\\d+\\.\\d{2}', 'cost $12.50', 5],
    ['(?<id>ab)+c', 'xababc', 1],
    ['a+?b', 'aab', 0],
    ['\\p{L}+\\d', '-- Größe7', 3],
    ['[😀-😂]', 'a😁', 1],
    ['[(+*)]+', 'x(+)', 1],
  ];
  for (const [p, line, want] of cases) assert.equal(at(p, line), want, `${p} in ${JSON.stringify(line)}`);
});

test('grep rejects what it does not support, with clear messages', () => {
  assert.throws(() => agent.compileGrep('(a)\\1'), /does not support back-references/);
  assert.throws(() => agent.compileGrep('\\k<id>'), /does not support back-references/);
  assert.throws(() => agent.compileGrep('price(?= USD)'), /does not support lookahead or lookbehind/);
  assert.throws(() => agent.compileGrep('(?<!x)y'), /does not support lookahead or lookbehind/);
  assert.throws(() => agent.compileGrep('x'.repeat(201)), /limited to 200 characters/);
  assert.throws(() => agent.compileGrep('  '), /grep is empty/);
  assert.throws(() => agent.compileGrep('price ('), /Invalid grep pattern: missing \). Escape special characters/);
  assert.throws(() => agent.compileGrep('a**'), /nothing to repeat/);
  assert.throws(() => agent.compileGrep('[z-a]'), /range out of order/);
  assert.throws(() => agent.compileGrep('\\q'), /unknown escape/);
  assert.throws(() => agent.compileGrep('a{1001}'), /limited to \{1000\}/);
  assert.throws(() => agent.compileGrep('((a{30}){30}){3}'), /too large once its repeats are counted/);
});

test('grep work stays bounded: no backtracking, and the deadline interrupts a long line', () => {
  const long = `${'a'.repeat(20_000)}!`;
  for (const p of ['(a+)+$', '(a|aa)*b', '(\\w+\\s?)*!x', '(.*a){10}x']) {
    const started = Date.now();
    assert.equal(agent.compileGrep(p).find(long), -1, p);
    assert.ok(Date.now() - started < 1500, `${p} took ${Date.now() - started} ms`);
  }
  // A large pattern on a long line returns "out of time" (-2) instead of running on.
  const heavy = agent.compileGrep('(a{1,30}){1,30}x');
  const started = Date.now();
  assert.equal(heavy.find('a'.repeat(200_000), Date.now() + 200), -2);
  assert.ok(Date.now() - started < 1000);
});

test('get_text separates a change badge from the value, in either order', () => {
  assert.equal(agent.separateChange('↓ 40.3% 89'), '↓40.3% · 89');
  assert.equal(agent.separateChange('↓40.3%89'), '↓40.3% · 89');
  assert.equal(agent.separateChange('89 ↓ 40.3%'), '89 · ↓40.3%');
  assert.equal(agent.separateChange('↑ >1,000.0% 12,345'), '↑>1,000.0% · 12,345');
  assert.equal(agent.separateChange('[icon] 40.3% 89'), '[icon] 40.3% · 89');
  assert.equal(agent.separateChange('40% 3'), '40% 3');
  assert.equal(agent.separateChange('1 234,5%'), '1 234,5%');
  assert.equal(agent.separateChange('Store 1'), 'Store 1');
});

test('trend icons give a direction only from unambiguous cues', () => {
  assert.equal(agent.directionCue('arrow-down'), '↓');
  assert.equal(agent.directionCue('TrendingUpIcon'), '↑');
  assert.equal(agent.directionCue('icon caret_up'), '↑');
  assert.equal(agent.directionCue('Decreased'), '↓');
  assert.equal(agent.directionCue('chart-icon'), null);
  assert.equal(agent.directionCue('arrow-up arrow-down'), null, 'both directions: no guess');
  assert.equal(agent.directionCue('setup'), null);
  assert.equal(agent.directionCue(''), null);
});
