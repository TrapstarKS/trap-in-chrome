/**
 * Display names for MCP clients, from the clientInfo they send in `initialize`.
 * The name shown in the browser (tab groups, page indicator, popup) always comes from the
 * client itself; this only tidies common identifiers such as "claude-code" or
 * "codex-mcp-client". Unknown clients keep their own title or name.
 */

const KNOWN = new Map([
  ['claude-code', 'Claude Code'],
  ['claude-ai', 'Claude'],
  ['codex', 'Codex'],
  ['cursor-vscode', 'Cursor'],
  ['cursor', 'Cursor'],
  ['visual-studio-code', 'VS Code'],
  ['vscode', 'VS Code'],
  ['windsurf', 'Windsurf'],
  ['gemini-cli', 'Gemini CLI'],
  ['zed', 'Zed'],
  ['cline', 'Cline'],
  ['goose', 'Goose'],
  ['continue', 'Continue'],
  ['mcp-inspector', 'MCP Inspector'],
]);

const FALLBACK = 'AI agent';

function clean(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function slug(value) {
  return value
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/-?mcp-?client$/, '')
    .replace(/-client$/, '')
    .replace(/-mcp$/, '')
    .replace(/^-+|-+$/g, '');
}

/** Returns a short, human-readable client name (at most 48 characters). */
export function clientDisplayName(info) {
  const title = clean(info?.title);
  const name = clean(info?.name);
  for (const candidate of [title, name]) {
    if (!candidate) continue;
    const known = KNOWN.get(slug(candidate));
    if (known) return known;
  }
  if (title) return title.slice(0, 48);
  if (!name) return FALLBACK;
  // A name with capitals or spaces is already meant for people.
  if (/[A-Z ]/.test(name)) return name.slice(0, 48);
  const words = slug(name).split('-').filter(Boolean);
  if (!words.length) return FALLBACK;
  return words
    .map((w) => (w.length <= 3 && /^(ai|mcp|cli|ide|api)$/.test(w) ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1)))
    .join(' ')
    .slice(0, 48);
}
