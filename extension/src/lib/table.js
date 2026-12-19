/**
 * Pure helpers for extract_table: careful number parsing, value and change ("89 ↓ 40.3%")
 * splitting, and JSON or CSV output. Shared by the background and the tests.
 */

const DECIMAL_COMMA = /^(af|az|be|bg|bs|ca|cs|da|de|el|es|et|eu|fi|fo|fr|gl|hr|hu|hy|id|is|it|ka|kk|ky|lt|lv|mk|mn|nb|nl|nn|no|pl|pt|ro|ru|sk|sl|sq|sr|sv|tr|uk|uz|vi)\b/i;
const DECIMAL_POINT_EXCEPTIONS = /^(de-ch|de-li|it-ch|fr-ch|es-(mx|us|pr|do|gt|hn|ni|pa|sv|cu|ph)|pt-mo)\b/i;
const MINUS = /[−‒–﹣－]/g;
const GROUP_SPACE = /[\s'   ]/;
const UP = /[↑▲△⬆]/;
const DOWN = /[↓▼▽⬇]/;

/** True when the page language writes 1.234,5 rather than 1,234.5. */
export function usesDecimalComma(lang) {
  const l = String(lang ?? '').trim().replace('_', '-');
  if (DECIMAL_POINT_EXCEPTIONS.test(l)) return false;
  return DECIMAL_COMMA.test(l);
}

function groupsOk(intPart, sep) {
  const groups = intPart.split(sep);
  return /^\d{1,3}$/.test(groups[0]) && groups.slice(1).every((g) => /^\d{3}$/.test(g));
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
  const m = /^([+-])?\s*([$€£¥₹₩₽¢])?\s*([+-])?\s*(\d[\d.,\s'   ]*\d|\d)\s*(€|₽|zł|kr)?$/.exec(t);
  if (!m) return null;
  const sign = m[1] || m[3] || '';
  if (m[1] && m[3]) return null;
  let digits = m[4];
  const comma = usesDecimalComma(lang);
  // Spaces and apostrophes only ever group thousands.
  if (GROUP_SPACE.test(digits)) {
    const [intPart, ...rest] = digits.split(/[.,]/);
    const decimalSep = digits.match(/[.,]/g);
    if (rest.length > 1 || !groupsOk(intPart, /[\s'   ]/)) return null;
    digits = intPart.replace(/[\s'   ]/g, '') + (rest.length ? `.${rest[0]}` : '');
    if (decimalSep && rest[0] === '') return null;
  } else if (digits.includes('.') && digits.includes(',')) {
    const decimal = digits.lastIndexOf('.') > digits.lastIndexOf(',') ? '.' : ',';
    const group = decimal === '.' ? ',' : '.';
    const [intPart, frac, extra] = digits.split(decimal);
    if (extra !== undefined || !groupsOk(intPart, group) || !/^\d+$/.test(frac)) return null;
    digits = `${intPart.split(group).join('')}.${frac}`;
  } else if (digits.includes(',')) {
    const parts = digits.split(',');
    if (comma && parts.length === 2) digits = `${parts[0]}.${parts[1]}`;
    else if (!comma && groupsOk(digits, ',')) digits = parts.join('');
    else return null;
  } else if (digits.includes('.')) {
    const parts = digits.split('.');
    if (comma) {
      if (!groupsOk(digits, '.')) return null;
      digits = parts.join('');
    } else if (parts.length > 2) {
      return null; // "1.234.567" on a decimal-point page is not a number we can trust
    }
  }
  if (!/^\d+(\.\d+)?$/.test(digits)) return null;
  // Leading zeros (codes such as 01234) and very long digit runs (ids) stay text.
  if (/^0\d/.test(digits) || digits.replace('.', '').length > 15) return null;
  const n = Number(digits);
  if (!Number.isFinite(n)) return null;
  const value = sign === '-' || negative ? -n : n;
  return Object.is(value, -0) ? 0 : value;
}

// A percent change: optional "[icon]", trend arrow, sign and qualifier, then a number and "%".
const CHANGE = String.raw`(\[icon\]\s*)?([↑↓▲▼△▽⬆⬇])?\s*([+-])?\s*([<>≤≥~≈])?\s*([+-])?\s*(\d(?:[\d.,']*\d)?)\s*%`;
const VALUE_THEN_CHANGE = new RegExp(String.raw`^(.*?)\s*(?:·\s*)?\(?\s*${CHANGE}\s*\)?$`);
const CHANGE_THEN_VALUE = new RegExp(String.raw`^\(?\s*${CHANGE}\s*\)?\s*(?:·\s*)?(.+)$`);
const PERCENT_NUMBER = /^(?:\d{1,3}(?:,\d{3})+|\d{1,3}(?:\.\d{3})+|\d{1,3}(?:'\d{3})+|\d+)(?:[.,]\d+)?$/;

function changeOf(m, offset) {
  const [icon, arrow, sign1, qualifier, sign2, number] = m.slice(offset, offset + 6);
  if (!PERCENT_NUMBER.test(number)) return null;
  let sign = sign1 || sign2 || '';
  if (!sign && arrow) sign = UP.test(arrow) ? '+' : DOWN.test(arrow) ? '-' : '';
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
  if (!t || t.length > 80) return null;
  let m = VALUE_THEN_CHANGE.exec(t);
  if (m) {
    const change = changeOf(m, 2);
    const rest = m[1].trim();
    if (change && !rest) return { value: null, delta: change.delta };
    const value = change ? parseNumber(rest, { lang }) : null;
    if (value !== null) return { value, delta: change.delta };
  }
  m = CHANGE_THEN_VALUE.exec(t);
  if (m) {
    const change = changeOf(m, 1);
    const value = change?.cued ? parseNumber(m[7].trim(), { lang }) : null;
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
  if (/^[=@\t\r]/.test(s) || (/^[+-]/.test(s) && !/^[+-]\d[\d.,]*%?$/.test(s))) s = `'${s}`;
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
