// Number parsing and JSON/CSV output of extract_table.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cellValue, csvField, parseNumber, rowsToObjects, splitChange, toCsv, toJson, uniqueColumns, usesDecimalComma } from '../extension/src/lib/table.js';

test('numbers with thousands separators, signs and currencies', () => {
  assert.equal(parseNumber('1,234'), 1234);
  assert.equal(parseNumber('1,234,567.89'), 1234567.89);
  assert.equal(parseNumber('-12'), -12);
  assert.equal(parseNumber('−12.5'), -12.5, 'Unicode minus');
  assert.equal(parseNumber('(1,200)'), -1200, 'accounting negative');
  assert.equal(parseNumber('$89'), 89);
  assert.equal(parseNumber('-$89'), -89);
  assert.equal(parseNumber('1 234 567'), 1234567);
  assert.equal(parseNumber("1'234.5"), 1234.5);
  assert.equal(parseNumber('0'), 0);
  assert.equal(parseNumber('0.25'), 0.25);
});

test('decimal commas only when the page language uses them', () => {
  assert.equal(usesDecimalComma('de-DE'), true);
  assert.equal(usesDecimalComma('pt-BR'), true);
  assert.equal(usesDecimalComma('de-CH'), false);
  assert.equal(usesDecimalComma('en-US'), false);
  assert.equal(parseNumber('1.234,5', { lang: 'de' }), 1234.5);
  assert.equal(parseNumber('1.234', { lang: 'de' }), 1234);
  assert.equal(parseNumber('1,5', { lang: 'pt-BR' }), 1.5);
  assert.equal(parseNumber('1,5'), null, 'ambiguous on an English page');
  assert.equal(parseNumber('1.5', { lang: 'de' }), null, 'ambiguous on a German page');
});

test('text that only looks numeric stays text', () => {
  for (const t of ['', 'abc', '1.2K', 'v1.2.3', '2026-12-19', '12/19', '01234', '1234567890123456', '1,23', '1.234.567', '12 apples', '1,2,3']) {
    assert.equal(parseNumber(t), null, t);
  }
});

test('values with a percent change keep the sign they show and never invent one', () => {
  assert.deepEqual(splitChange('89 -40.3%'), { value: 89, delta: '-40.3%' });
  assert.deepEqual(splitChange('89 ↓ 40.3%'), { value: 89, delta: '-40.3%' });
  assert.deepEqual(splitChange('1,204 ▲12%'), { value: 1204, delta: '+12%' });
  assert.deepEqual(splitChange('89 40.3%'), { value: 89, delta: '40.3%' }, 'no direction shown: none invented');
  assert.deepEqual(splitChange('89 [icon] 40.3%'), { value: 89, delta: '[icon] 40.3%' });
  assert.deepEqual(splitChange('89 (+3%)'), { value: 89, delta: '+3%' });
  assert.equal(splitChange('About 40%ish'), null);
  assert.equal(splitChange('Team A 40%'), null, 'text before the change stays text');
});

test('a change badge before the value is read the same as one after it', () => {
  assert.deepEqual(cellValue('↓ 40.3% 89'), { value: 89, delta: '-40.3%' });
  assert.deepEqual(cellValue('↓40.3%89'), { value: 89, delta: '-40.3%' }, 'adjacent text without spaces');
  assert.deepEqual(cellValue('↓40.3% · 89'), { value: 89, delta: '-40.3%' }, 'the get_text form');
  assert.deepEqual(cellValue('89 · ↓40.3%'), { value: 89, delta: '-40.3%' });
  assert.deepEqual(cellValue('▲ 12% 1,204'), { value: 1204, delta: '+12%' });
  assert.deepEqual(cellValue('[icon] 40.3% 89'), { value: 89, delta: '[icon] 40.3%' }, 'an unnamed icon gives no sign');
  assert.deepEqual(cellValue('↑ >1,000.0% 12,345'), { value: 12345, delta: '>+1,000.0%' }, 'qualifier and grouping kept');
  assert.deepEqual(cellValue('< 0.1% 7'), { value: 7, delta: '<0.1%' });
  assert.deepEqual(cellValue('~5% 1,000'), { value: 1000, delta: '~5%' });
  assert.deepEqual(cellValue('89 ↓ ≥40%'), { value: 89, delta: '≥-40%' });
  assert.equal(cellValue('40% 3'), '40% 3', 'a bare percent then a number has no cue: stays text');
  assert.equal(cellValue('Top 40% 2024'), 'Top 40% 2024');
});

test('column names are unique and never lost', () => {
  assert.deepEqual(uniqueColumns(['Name', 'Name', '', 'Name (2)', '  ']), ['Name', 'Name (2)', 'Column 3', 'Name (2) (2)', 'Column 5']);
  const rows = rowsToObjects(uniqueColumns(['__proto__', 'constructor', 'x']), [['a', 'b', 'c']]);
  assert.equal(Object.getPrototypeOf(rows[0]), Object.prototype, 'no prototype change');
  assert.deepEqual(Object.keys(rows[0]), ['__proto__', 'constructor', 'x']);
  assert.equal(rows[0].constructor, 'b');
  assert.equal(JSON.parse(JSON.stringify(rows[0])).__proto__, 'a');
});

test('cell values: empty is null, numbers convert, other text stays', () => {
  assert.equal(cellValue('  '), null);
  assert.equal(cellValue('1,234'), 1234);
  assert.deepEqual(cellValue('89 -40.3%'), { value: 89, delta: '-40.3%' });
  assert.equal(cellValue('-40.3%'), '-40.3%');
  assert.equal(cellValue('Alpha  beta'), 'Alpha beta');
  const rows = rowsToObjects(['Name', 'Visits', 'Change'], [['Alpha', '1,234', '89 -40.3%'], ['Beta']]);
  assert.deepEqual(rows, [
    { Name: 'Alpha', Visits: 1234, Change: { value: 89, delta: '-40.3%' } },
    { Name: 'Beta', Visits: null, Change: null },
  ]);
});

test('CSV quotes fields and neutralizes spreadsheet formulas', () => {
  assert.equal(csvField('a,b'), '"a,b"');
  assert.equal(csvField('say "hi"'), '"say ""hi"""');
  assert.equal(csvField('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
  assert.equal(csvField('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(csvField('+cmd'), "'+cmd");
  assert.equal(csvField('-12.5'), '-12.5');
  assert.equal(csvField(-12.5), '-12.5');
  assert.equal(csvField({ value: 89, delta: '-40.3%' }), '89 -40.3%');
  assert.equal(csvField(null), '');
  assert.equal(toCsv(['A', 'B'], [{ A: 1, B: 'x' }]), 'A,B\n1,x');
});

test('JSON output has one row per line and reports completeness', () => {
  const out = toJson({ columns: ['A'], rows: [{ A: 1 }, { A: 2 }], pages: 2, complete: false, notes: ['Stopped at maxRows 2.'] });
  assert.deepEqual(JSON.parse(out), { columns: ['A'], rows: [{ A: 1 }, { A: 2 }], pages: 2, complete: false, notes: ['Stopped at maxRows 2.'] });
  assert.equal(out.split('\n').length, 4);
  assert.deepEqual(JSON.parse(toJson({ columns: [], rows: [], pages: 1, complete: true })), { columns: [], rows: [], pages: 1, complete: true });
});
