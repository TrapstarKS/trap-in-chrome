/**
 * Pure helpers for extract_table: careful number parsing, value and change ("89 ↓ 40.3%")
 * splitting, and JSON or CSV output. Shared by the background and the tests.
 */

const MINUS = /[−‒–﹣－]/g;
const GROUP_MARK = /[\s'’]/;
const UP = /[↑▲△⬆]/;
const DOWN = /[↓▼▽⬇]/;

// Cache one language so we only create a formatter once per table.
let lastFormat;
function numberFormat(lang) {
  const tag = typeof lang === 'string' && lang.length <= 100 ? lang : '';
  if (lastFormat?.tag === tag) return lastFormat;
  lastFormat = { tag, comma: false, indianGrouping: false };
  const locale = tag.trim().replaceAll('_', '-');
  if (!locale) return lastFormat;
  try {
    // An unsupported locale would otherwise use the browser's own language.
    if (Intl.NumberFormat.supportedLocalesOf(locale).length) {
      const sample = new Intl.NumberFormat(locale, { numberingSystem: 'latn' }).format(1234567.8);
      lastFormat.comma = sample.endsWith(',8');
      lastFormat.indianGrouping = sample.startsWith('12,34,567');
    }
  } catch {
    // Malformed language tag. Use the same conventions as an unspecified language.
  }
  return lastFormat;
}

/** True when the page language writes 1.234,5 rather than 1,234.5. */
export function usesDecimalComma(lang) {
  return numberFormat(lang).comma;
}

function groupsOk(intPart, sep, indianGrouping = false) {
  if (indianGrouping && sep === ',' && /^\d{1,2}(?:,\d{2})+,\d{3}$/.test(intPart)) return true;
  const groups = intPart.split(sep);
  return /^\d{1,3}$/.test(groups[0]) && groups.slice(1).every((g) => /^\d{3}$/.test(g));
}

// Validate all groups before removing separators. When only one kind of
// punctuation appears, use the page's decimal convention.
function normalizedDigits(digits, { comma, indianGrouping }) {
  const mark = digits.match(GROUP_MARK)?.[0];
  if (mark) {
    const [intPart, ...rest] = digits.split(/[.,]/);
    if (rest.length > 1 || !groupsOk(intPart, mark)) return null;
    digits = [intPart.replaceAll(mark, ''), ...rest].join('.');
  } else if (digits.includes('.') && digits.includes(',')) {
    const decimal = digits.lastIndexOf('.') > digits.lastIndexOf(',') ? '.' : ',';
    const group = decimal === '.' ? ',' : '.';
    const [intPart, frac, extra] = digits.split(decimal);
    if (extra !== undefined || !groupsOk(intPart, group, indianGrouping)) return null;
    digits = intPart.replaceAll(group, '') + '.' + frac;
  } else if (digits.includes(',') || digits.includes('.')) {
    const sep = digits.includes(',') ? ',' : '.';
    if (sep === (comma ? ',' : '.')) digits = digits.replace(sep, '.');
    else if (groupsOk(digits, sep, indianGrouping)) digits = digits.replaceAll(sep, '');
    else return null;
  }
  return /^\d+(\.\d+)?$/.test(digits) ? digits : null;
}

/**
 * Parses a plain number such as "1,234.5", "1.234,5" (with a decimal-comma page language),
 * "1 234", "-12", "(1,200)" or "$89". Returns null when the text is not clearly one number:
 * "1,5" on an English page, "1.2K", "v1.2.3" and dates stay text.
 */
export function parseNumber(text, { lang = '' } = {}) {
  let t = String(text ?? '').trim().replace(MINUS, '-');
  if (!t || t.length > 40) return null;
  let negative = false;
  if (/^\(.+\)$/.test(t)) {
    negative = true;
    t = t.slice(1, -1).trim();
  }
  const m = /^([+-])?\s*(R\$|[$€£¥₹₩₽¢])?\s*([+-])?\s*(\d[\d.,\s'’]*\d|\d)\s*(R\$|€|₽|zł|kr)?$/.exec(t);
  if (!m) return null;
  const sign = m[1] || m[3] || '';
  if ((m[1] && m[3]) || (negative && sign) || (m[2] && m[5])) return null;
  const digits = normalizedDigits(m[4], numberFormat(lang));
  if (!digits || /^0\d/.test(digits)) return null; // Keep codes such as 01234 as text.
  // Stay within 15 significant digits, including all integer digits for IDs.
  // Padding zeros in fractions do not cost precision.
  if (digits.length > 15) {
    const [integer, fraction = ''] = digits.split('.');
    const significant = (integer + fraction.replace(/0+$/, '')).replace(/^0+/, '');
    if (significant.length > 15) return null;
  }
  const n = Number(digits);
  if (!Number.isFinite(n)) return null;
  const value = sign === '-' || negative ? -n : n;
  return Object.is(value, -0) ? 0 : value;
}

// Match grouped percentages first so "1 234,5%" is not split into two values.
const PERCENT_NUMBER = String.raw`\d{1,3}(?: \d{3})+(?:[.,]\d+)?|\d(?:[\d.,'’]*\d)?`;
const CHANGE =
  String.raw`(?<open>\()?\s*(?<icon>\[icon\]\s*)?(?<arrow>[↑↓▲▼△▽⬆⬇])?\s*` +
  String.raw`(?<sign1>[+-])?\s*(?<qualifier>[<>≤≥~≈])?\s*(?<sign2>[+-])?\s*` +
  String.raw`(?<number>${PERCENT_NUMBER})\s*%\s*(?<close>\))?`;
const VALUE_THEN_CHANGE = new RegExp(String.raw`^(?<value>.*?)\s*(?:·\s*)?${CHANGE}$`);
const CHANGE_THEN_VALUE = new RegExp(String.raw`^${CHANGE}\s*(?:·\s*)?(?<value>.+)$`);

function changeOf({ open, icon, arrow, sign1, qualifier, sign2, number, close }, lang) {
  if (Boolean(open) !== Boolean(close) || (sign1 && sign2)) return null;
  // Deltas retain the displayed digits, so either decimal convention is safe.
  const format = numberFormat(lang);
  if (!normalizedDigits(number, format) && !normalizedDigits(number, { ...format, comma: !format.comma })) return null;
  const direction = UP.test(arrow) ? '+' : DOWN.test(arrow) ? '-' : '';
  const sign = sign1 || sign2 || direction;
  if (direction && direction !== sign) return null;
  return { delta: `${icon && !sign ? '[icon] ' : ''}${qualifier ?? ''}${sign}${number}%`, cued: Boolean(icon || arrow || sign || qualifier) };
}

/**
 * Splits a cell into a value and a percent change, in either order: "89 -40.3%", "89 ↓ 40.3%",
 * "89 · ↓40.3%", "↓ 40.3% 89" and "↑ >1,000.0% 12,345" give { value, delta } with the sign
 * from the text or the arrow and any qualifier kept ("<", ">", "~"). A change with no sign and
 * no arrow keeps no sign: the direction is never guessed. A change before the value needs a cue
 * (arrow, sign, qualifier or [icon]), so "40% 3" stays text. Returns null when the text is not
 * a value with a change.
 */
export function splitChange(text, { lang = '' } = {}) {
  const t = String(text ?? '').trim().replace(MINUS, '-').replace(/\s+/g, ' ');
  if (t.length > 80 || !t.includes('%')) return null;
  for (const pattern of [VALUE_THEN_CHANGE, CHANGE_THEN_VALUE]) {
    const parts = pattern.exec(t)?.groups;
    if (!parts) continue;
    const change = changeOf(parts, lang);
    if (!change || (pattern === CHANGE_THEN_VALUE && !change.cued)) continue;
    if (!parts.value) return { value: null, delta: change.delta };
    const value = parseNumber(parts.value, { lang });
    if (value !== null) return { value, delta: change.delta };
  }
  return null;
}

/** A cell as JSON: null when empty, a number, { value, delta }, or the text. */
export function cellValue(text, { lang = '' } = {}) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  const n = parseNumber(t, { lang });
  if (n !== null) return n;
  const change = splitChange(t, { lang });
  if (change) return change.value === null ? change.delta : change;
  return t;
}

/**
 * Column names that are safe and distinct as JSON keys: empty names become "Column N",
 * repeated names get " (2)", " (3)" and long names are shortened.
 */
export function uniqueColumns(names) {
  const out = [];
  const used = new Set();
  names.forEach((raw, i) => {
    const base = String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) || `Column ${i + 1}`;
    let name = base;
    for (let n = 2; used.has(name); n++) name = `${base} (${n})`;
    used.add(name);
    out.push(name);
  });
  return out;
}

/** Rows as objects keyed by column name. Names such as "__proto__" stay ordinary keys. */
export function rowsToObjects(columns, rows, { lang = '' } = {}) {
  return rows.map((cells) => {
    const obj = {};
    columns.forEach((col, i) => {
      Object.defineProperty(obj, col, { value: cellValue(cells[i] ?? '', { lang }), enumerable: true, writable: true, configurable: true });
    });
    return obj;
  });
}

/** One CSV field. Text that a spreadsheet would run as a formula is prefixed with '. */
export function csvField(value) {
  let s;
  if (value === null || value === undefined) s = '';
  else if (typeof value === 'object') s = value.value === null ? String(value.delta) : `${value.value} ${value.delta}`;
  else s = String(value);
  const formula = /^[\t\r\n]/.test(s) || (/^\s*[=+@-]/.test(s) && !/^[+-]\d[\d.,]*%?$/.test(s));
  if (typeof value !== 'number' && formula) s = `'${s}`;
  return /[",\n\r]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(columns, objects) {
  const lines = [columns.map(csvField).join(',')];
  for (const row of objects) lines.push(columns.map((c) => csvField(row[c])).join(','));
  return lines.join('\n');
}

/** Compact JSON with one row per line, so long tables stay readable. */
export function toJson({ columns, rows, pages, complete, notes = [] }) {
  const head = `{"columns":${JSON.stringify(columns)},"rows":[`;
  const body = rows.map((r) => JSON.stringify(r)).join(',\n');
  const tail = `],"pages":${pages},"complete":${complete}${notes.length ? `,"notes":${JSON.stringify(notes)}` : ''}}`;
  return rows.length ? `${head}\n${body}\n${tail}` : `${head}${tail}`;
}
